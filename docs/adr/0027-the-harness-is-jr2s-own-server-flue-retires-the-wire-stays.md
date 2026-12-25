# The Harness is jr2's own server: flue retires, the wire stays

jr2 has been programming around its Harness, not with it. The evidence is the ADR trail itself.
[ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)'s entire codegen-at-pod-start mechanism —
generated shims, a boot-time `flue build`, agent names frozen at that build — exists because flue offers no programmatic
server assembly; its own Considered options says so. [ADR-0026](0026-a-turn-that-is-over-is-never-prompted.md) was
forced by a foreign advisory session jr2 never asked for, and records a rejection ("there is nothing on the wire to
branch on") that is only true because someone else writes the wire.
[ADR-0023](0023-the-harness-prints-the-conversation.md)'s printer needed a loopback SSE client plus a 40-attempt
404-chase against flue's own parking behavior. The `flue-contract` tier ([ADR-0010](0010-bdd-acceptance-tests.md)) holds
a test asserting a defect we are waiting on someone else to fix: on pinned beta.9, an abort landing mid-stream erases
the assistant message from every later turn — fixed only on flue's unreleased line. And the Agent tool-restriction gap
has no seat in beta.9 at all: `SandboxFactory.tools` replaces the whole list, the default tools are private to a bundled
chunk, and ADR-0018's recorded escape hatch — "eject to a real flue project" — un-decides ADR-0018.

Waiting was the standing plan, and flue 2.0 ends it. The 2.0 nightlies do export tool constructors, but as part of a
rewrite: `defineAgent` is gone (an `AgentFunction` with hooks replaces it), `connectMcpServer` is renamed, the workflow
exports are absent from the runtime index, and the schema resets. `latest` has sat frozen at `1.0.0-beta.9` for a month
while all activity lands on an unannounced 2.0 line. That is a framework heading somewhere else, carrying our defect fix
with it.

Meanwhile the thing jr2 actually needs from flue is small, and jr2 already owns its specification. The Orchestrator
imports `@flue/sdk` in exactly one module (`flue-client.ts`), uses three verbs — send, wait, abort — behind
`AgentRunPort`, and persists a three-string admission handle. The stub Harness (`stub-harness.ts`) is a hand-written,
SDK-verified model of the five wire endpoints. And the base flue builds on is public: `@earendil-works/pi-agent-core`
(MIT, independent of flue's authors) — from which flue imports only the low-level `Agent` loop and reimplements the
rest. jr2 takes the same slim core: pi-agent-core gives the `Agent` loop, its tool hooks (`beforeToolCall`,
`finishTurn`, `prepareRequest`), the abort, the steering queue and an in-process event stream. The tool-restriction gap
does not exist for a caller that owns tool assembly. jr2 owns the rest: the engine part on disk, the I/O of the Working
tools, and `grep`. The other Working tools and Compaction are pi-coding-agent's, at the same pin, over jr2's I/O and
jr2's engine part ([ADR-0036](0036-a-turn-compacts-its-own-context-mid-flight.md)).

## Decision

- **jr2 owns its Harness: `@jr2/harness` at `packages/harness`**, built on `@earendil-works/pi-agent-core` +
  `@earendil-works/pi-ai` (pinned exact; a minor can break, and pi 1.0 removed the session, Compaction and the coding
  tools from pi-agent-core) and Hono, which the repo already uses. The stock image is a Kit image, and it runs in a
  Custodian ([ADR-0005](0005-sandbox-pod-composition.md)). It needs nothing from a Sandbox Image: jr2 brings a `ripgrep`
  beside the guest agent for the `grep` and `find` tools
  ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)).
- **pi is the engine, not the contract.** The Harness keeps its contract in jr2's own shapes. One seam (`Engine`,
  `engine.ts`) is the interface between the Turn and the engine. The Turn gives the engine one Submission's run: the
  model, the thinking level, the system prompt, the tools, the context and the prompt. It hears the run as events
  (`message_end`, `step_boundary`, `tool_start`, `tool_end`), and it can `steer` and `abort` the run. It counts the
  Runaway watch's steps at `tool_start` (ADR-0035): the engine sends `tool_start` for every call of a model answer, in
  order, before it checks the tool or the arguments, and the event carries the call's name and arguments. A listener can
  abort the run there. `tool_end` carries the call's result. The calls of one model answer can end in another order than
  the model's, and the Turn writes their results to the engine part in the model's order: a result waits until each call
  before it has its result. Inside the run, the Turn decides through five hooks:
  - `convertToLlm`: the messages that the provider gets.
  - `beforeRequest`: Compaction (ADR-0036).
  - `beforeToolCall`: in the model's order, before any call of the model answer runs. The block of a second pick of one
    model answer (ADR-0024), and the block of a tripped runaway watch (ADR-0035). A block can also abort the run.
  - `beforeToolRun`: when a call's turn to run comes. The block of a call after a pick that ended the Turn (ADR-0024),
    and the jr2 answer of a call that an abort found waiting.
  - `endsRun`: the end of the run at the step boundary, after a trip or when the Turn is over.

  **The order rule.** The engine runs the tool calls of one model answer in a fair line, in the order the model wrote
  them (`tool-barrier.ts`). A tool is shared or exclusive. The shared tools are the Working tools that change nothing:
  `read`, `grep` and `find`. Every other tool is exclusive: `write`, `edit`, `bash`, each MCP tool and each Menu pick. A
  tool is exclusive unless it says that it is shared (`EngineTool.shared`).
  - A shared call starts when no earlier exclusive call is in the line or running. At most 8 shared calls run at the
    same time.
  - An exclusive call starts when every earlier call has ended. No later call starts until it ends.
  - The line is first in, first out. A later call never starts before an earlier call. So a read that the model wrote
    after a `write` waits for the `write`, also when a slot for a read is free.
  - A call's place goes when the call ends, also when it throws. An abort ends the wait of each call in the line: the
    call does not run.

  The rule is part of the seam, not a choice of pi's. The classification is on the seam's tool shape, and each adapter
  must keep the rule. The pi adapter sets pi's `toolExecution: "parallel"` and keeps the line itself: pi prepares every
  call of a model answer in the model's order (`tool_start`, then `beforeToolCall`), and only then starts each prepared
  call. Each call waits for its turn in the line inside its execution. Then it asks `beforeToolRun`, runs, and tells its
  `tool_end` before its place goes. pi gives the results (`message_end`) in the model's order after the last call ends.

  The reason for the order is a measurement on the real Anthropic API (Haiku 5.5, 2026-10-22), in the `@model` claim
  `continue-after-signed-push`
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)). The model sent
  `bash` with `git add … && git commit …` and the pick `publish` in one model answer. On pi's `parallel` alone, in 3 of
  10 trials, `publish` pushed before the commit existed. A `write` and a `bash` test run in one model answer had the
  same race. The rule keeps both orders, because `bash`, `publish` and `write` are exclusive. The reason for the shared
  calls is speed: a model often reads several files, or searches several times, in one model answer, and those calls
  change nothing that a later call reads. Five facts follow:
  - Only the first pick of a model answer runs
    ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)). The model wrote a later one before it
    read the first one's answer. The seam states two more facts, so that the Turn can find the first pick by itself. The
    engine tells a model answer (`message_end`) before it asks `beforeToolCall` about a call of it. And it asks only
    about a call of a tool the run has, with valid arguments. So the first pick is the first that reached
    `beforeToolCall` in that model answer. A call of an unknown tool, or with invalid arguments, gets the engine's own
    error, and it is never the first pick. A list of the model answer's calls would name such a call, and it would need
    an id that some providers do not send.
  - A call after a pick whose answer ended the Turn does not run. A pick is exclusive, so the call comes to run after
    the pick's end, and `beforeToolRun` blocks it. `endsRun` then ends the run at the step boundary, so no model request
    follows. The Submission does not settle then: it waits for the Orchestrator's sweep, which says how the Turn ended
    (ADR-0024), at most 10 s.
  - A Runaway's trip ([ADR-0035](0035-a-runaway-turn-is-ended-rerolled-once-then-a-fault.md)) comes at a call's
    `tool_start`, before any call of its model answer runs. So no call of that model answer runs: the tripping call and
    each call before it that `beforeToolCall` let through read `Operation aborted`, and a call that it blocked reads the
    block's text. The engine takes up no later call, and gives it no result.
  - After an abort, no call of that model answer starts. A call that the abort found in the line reads jr2's answer:
    "This call did not run: your turn ended before it started." The engine takes up no call after an abort that came at
    a `tool_start`, and gives it no result. When the run ends, the Turn writes the same answer for each such call in the
    engine part. Without it, pi-ai answers "No result provided", which does not say whether the call ran.
    [ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md) gives the restart's case: a pick runs alone, after
    each call before it ended, so the result of each call before it is in the engine part, and a pick was out only when
    it is the first call with no result.
  - Each "did not run" result is an error result: a blocked call, and a call that the run never started. The call did
    not do its work, and the model may make it again. A cut or unsent pick's answer (ADR-0031) is not an error, and
    neither is the answer of a pick that the Harness may have delivered (ADR-0002), because an error reads as a failed
    pick, and a cut pick may have run.

  **The bound on results.** The Turn bounds the result of each tool that it offers, beside each tool's own bound
  (`tool-result-bound.ts`). The text of a result of a Working tool or an MCP tool holds at most 128 KiB, above each
  tool's own bound, and the model reads `[jr2 cut this result at 128 KiB]` at a cut. A pick's answer has no such bound:
  its words are the Machine's, and a workflow can answer with more. The results of one model answer hold at most 32 MiB
  together, their text and the base64 of their images: the largest request of the Anthropic Messages API. A result past
  it is cut, and an image that does not fit is one line of jr2's text. The calls of one model answer end before the next
  request, and their results stay in the Harness's memory together: so the bound is on the model answer, not on one
  result.

  The seam's tools, events and hooks are jr2's types. The seam's messages are pi-ai's provider messages, plus a
  Compaction summary in pi's shape. pi-ai is the provider library, not the engine (see below), so these shapes are not
  the engine's. An adapter (`EngineAdapter`) opens the conversation's engine part and makes its engine. `pi-engine.ts`
  is the one adapter, and the one module that runs pi-agent-core. It holds pi's `Agent` loop, its hooks and events, and
  the leading system message that carries the system prompt and the tool declarations (pi 1.x's way).

  The engine part (ADR-0031) is engine-named: the adapter chooses its directory (`engine/pi`). Its format is jr2's
  transcript (`transcript.ts`), not pi's, because pi-agent-core keeps no conversation. The Turn and Compaction
  (ADR-0036) read and write it. So the adapter does not own the format. It owns the name. The name is the guard: only
  the engine that wrote a part is known to read it correctly, because that engine's loop decides what goes into it. So a
  Harness on another engine opens another directory, does not read pi's part, and continues from the record's history.

  pi-ai is the provider library that every engine sends its requests through, so the Harness uses it directly:
  - the model catalog and the custom provider (`provider.ts`);
  - the message and tool-declaration types;
  - the check of a tool call's arguments. pi-ai checks the arguments of each tool against its schema by one rule
    (pi-schema), for a TypeBox schema and a plain JSON Schema the same. Where a value does not agree with the schema and
    a conversion exists, it converts the value: `3.5` for an integer becomes `3`, `null` for a required string becomes
    `"null"`, one value for an array becomes an array of one, and `"42"` for a number becomes `42`. A Working tool gets
    the converted value: the Working tools are pi's own.
  - **A Menu pick and an MCP tool call are checked as the model wrote them, and a value that does not fit is refused.**
    Before pi-ai's conversion, jr2 checks the arguments against the schema with pi-schema and no conversion
    (`strict-arguments.ts`, each Menu tool's and MCP tool's `prepareArguments`). A refused call gets pi-ai's own text
    (`Validation failed for tool …`, each path and why, then the arguments it received) as its tool result, so the model
    can correct the call. Argument text that does not parse is pi's to refuse: pi-ai makes it `{}` and keeps the parse
    error beside it, which the check does not see. So empty arguments that pi refuses too go on to pi, which says the
    parse error and the text first (M17), and the model is not told that each field is missing. So the Delivery of a
    pick (a Door's, a Chart's) and the arguments that an MCP server gets are what the model wrote, and the printed
    conversation ([ADR-0023](0023-the-harness-prints-the-conversation.md)) shows the same values. Three reasons: a
    converted value is a silent change of data (`null` arrives as the word `"null"`); the Chart's refuse-then-fix loop
    is what the `chart-refusal` claim measures ([ADR-0070](0070-a-machine-lends-its-parts-to-a-chart.md)), and a
    conversion would let a Chart pass that the model never fixed; and the model reads a refusal where pi 1.4 refused, so
    what it reads stays as it was before 1.5. pi 1.4 also converted `"42"` for a number and `null` for a string to `""`;
    jr2 refuses both now. Conformance tests (M15, M16, M17, and the MCP suite's) hold the refusal for a pick and an MCP
    tool call, and M13 holds the conversion for a Working tool, so a bump that changes either fails them;
  - `uuidv7`, for the engine part's id, which goes to a provider as a prompt-cache key (pi-ai's `sessionId`).

  The Working tools' schemas are TypeBox, as upstream's tool definitions are. `Type` comes from `typebox`, a direct
  dependency, because pi-ai no longer exports it.

  The Harness also imports `@earendil-works/pi-coding-agent` (MIT), at the exact pin of its siblings: pi-coding-agent
  pins pi-agent-core and pi-ai, so the four pins (with pi-mcp) move together. Two modules of the Harness process import
  it: `pi-compaction.ts`, for Compaction (ADR-0036), and `pi-tools.ts`, for the Working tools (below). Each imports
  files of the package's `dist` by a file URL, not the package root. The root costs about 45 MB more in the Harness
  process than these files, and it adds signal-exit's `SIGINT` and `SIGTERM` listeners. A unit test fails when a pin
  bump moves one of these files or a name in it. The Harness imports none of pi's project context loaders: it does that
  walk itself, through the guest agent ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)).

  A second engine is a second adapter. One module chooses the Harness's adapter (`engine-choice.ts`), and the Turn names
  no adapter: a test rig can pass another (`TurnDeps.engineAdapter`). So a second engine changes `engine-choice.ts`, not
  the Turn. The Working tools, the printer, the transcript and Compaction do not change.

- **A guest harness meets the Submission seam, not the engine seam.** A program with an engine of its own, such as
  Claude Code, makes its own model requests and runs its own tools. So its Turn is a `RunSubmission` of its own, beside
  the Turn of the engine in the Harness, and the Conversation uses the one that the Agent's definition names
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)). The
  `Engine` seam stays the seam of an engine in the Harness.
- **The Working tools are pi-coding-agent's, and jr2 gives them their I/O.** `read`, `write`, `edit`, `bash` and `find`
  are upstream's tool definitions (`create*ToolDefinition`): their declarations, their result texts and their error
  texts are pi's, at the pin. jr2 gives each one its `Operations` (`tool-ops.ts`). The engine runs in the Harness
  process, in the Custodian, which runs jr2's code only and holds the control credential
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). So each file op of a
  Working tool, and each process that one starts — each `bash` call and what it runs, and the search tools' `rg`, `grep`
  or `find` — runs in the Sandbox, through the guest agent, with the env that the guest agent gives it. A failed file op
  reads as Node's error for the same system call, so the model reads the text that pi's own `fs` calls would give. A
  second engine keeps this rule: it is the Harness's, not pi's.
  - `grep` is jr2's. pi's own `grep` starts `rg` in the Harness process, outside the Sandbox, and it can download `rg`.
    jr2's `grep` runs `rg` in the Sandbox: the image's own, else the one that jr2 brings (ADR-0037). Its answer has pi's
    grep's bounds: at most 200 lines and 50 KB, each line cut at 500 characters, with pi's words for each cut. A
    minified bundle or a log has lines of megabytes, and the calls of one model answer to `grep` run at the same time,
    so an answer bounded in lines alone could exhaust the Harness.
  - `find` is pi's, with jr2's search: `rg --files` in the Sandbox, by pi's rules for a pattern and pi's ignore list.
  - jr2 changes what pi does in three places, each for a reason of the Sandbox or of the Harness process. `~` in a path
    is the `HOME` of the image's user in the Sandbox, not the Harness's (ADR-0076). `read` sends an image as its bytes
    and resizes none, and it omits a BMP with a text that says so, because a decode in the Harness process can take the
    process past its memory ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)). An image
    stays in the conversation, and each later request sends it again. So, in place of pi's resize, `read` fails for an
    image whose base64 is 4.5 MiB or more, with an error that names the file as the Sandbox has it and tells the model
    to read a smaller copy. The bound is pi's own for a resized image. It is below the 5 MB of base64 that Amazon
    Bedrock takes for one image. `bash` tells the model of no variable of pi's session (`PI_SESSION_ID` and the others):
    a command's env is the Sandbox's.
  - A capture (`working-tool-declarations.json`) holds the declaration of each Working tool as the model reads it, byte
    for byte. A pin bump that changes one fails the test, and the bump's commit writes the capture again after a person
    reads the change.
- **Assembly is runtime construction, not codegen.** `main.ts` constructs the server and listens; each admission carries
  its Agent's definition (ADR-0049), validated loudly and re-read per Submission. `boot.mjs`, the generated shims, the
  boot-time `flue build`, and the readiness lag it caused are deleted, and so — later — was the `JR2_AGENTS_JSON` roster
  this cut read at boot. The ADR-0018 contract — stock image, user-owned plain-data definitions — survives with its
  mechanism simplified.
- **The wire stays, and becomes normative.** The five endpoints the stub documents (`POST /agents/:name/:id`,
  updates/history views, long-poll, `POST .../abort {cause?, submissionId?} → {aborted}`) and the three-string admission
  `{streamUrl, offset, submissionId}` (jr2 now mints its own opaque values) are jr2's protocol, not flue's. The stub
  Harness, the admission ledger ([ADR-0016](0016-agent-turn-mechanics-are-internal.md)), `AgentRunPort`, and every
  mechanics/`@kind` assertion came through the move from flue byte-identical. Later decisions changed them in place. The
  sweep's cause and the outcome `ended` ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md))
  changed the stub's settlements, the port's `abort`, and the mechanics and `@kind` assertions of a Turn that its own
  pick ended. Long-poll is the only wait transport; the SDK's `?wait=result` and SSE paths are not part of the contract.
  The admit body is `{message, model?, thinkingLevel?}` — the optional dials
  ([ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)) are this Submission's override layer
  over the Agent's definition, omitted when unset, and an unresolvable one is a 400 at admission rather than a
  Submission that settles `failed` — a one-line addition precisely because the protocol is jr2's own.
- **The wire has one definition**, `wire.ts` of `@jr2/agent-protocol`: plain TypeScript types, and the constants that
  both sides use. The Harness serves it and the Orchestrator's client reads it. The Orchestrator is an npm package and
  the Harness is not ([ADR-0043](0043-the-kit-is-tested-as-installed-a-local-registry-stands-in-for-npm.md)), so neither
  can depend on the other, and what they share is a package of its own. A Harness can be older than its Orchestrator,
  and the client reads the events of an older one: where its view is wider than what a Harness sends now, a type beside
  the wire says so (`ReadStreamEvent`).

- **The re-owned semantics are stated, not inherited:**
  - **Per-instance queue: accept and queue.** A Submission is promoted when it is the first unsettled Submission of its
    conversation; admission order. [ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)'s correction
    — flue queues, and the ordered abort depends on it — is now a design jr2 asserts rather than a behavior it
    discovered.
  - **Abort sweeps, and says its cause.** The active Submission and everything queued at the moment the abort is
    processed settle in admission order. The response answers `{aborted: boolean}` (`false` on an idle instance).
    Arrival order at the Harness is the order; the client-side pending-abort await (ADR-0024) stays as the cross-request
    guarantee. The body is optional, and it is the Orchestrator's judgment of how the Turn ended:
    - `{cause: "pick", submissionId}` says that the Turn's own pick ended it. The active Submission settles `ended` when
      the body names it.
    - Every other body settles it `aborted`: no body, a body that does not parse, a cause the Harness does not know, or
      a `submissionId` of another Submission (or none).
    - The active Submission may still be running. Or its run may have ended because a pick found the Turn over, and it
      waits for this sweep. Either way the sweep settles it. When no sweep comes within 10 s, it settles `aborted` and
      says so.
    - A queued Submission never ran, so it settles `aborted` for every cause.
    - An Orchestrator from before the field still works on the wire. But it gives no cause, so its Turns settle
      `aborted`, every time.
  - **Settlement is `completed | ended | failed | aborted`**, and the Orchestrator is the one judge of how a Turn ended
    (ADR-0024). `completed`: the run returned, and the Turn is still open, so the Agent's Actor asks again (the nudge or
    the wake, ADR-0016). `ended`: the Turn's own pick ended the Turn, and the sweep said `cause: "pick"`. The pick may
    be from an earlier Submission of the same Turn: a nudge or a wake starts a new Submission in the same Turn.
    `failed`: the run threw, a Runaway included
    ([ADR-0035](0035-a-runaway-turn-is-ended-rerolled-once-then-a-fault.md)). `aborted`: something else ended the Turn,
    or no sweep came in time, or it was over before it started
    ([ADR-0026](0026-a-turn-that-is-over-is-never-prompted.md)). `failed` and `aborted` carry an error, `aborted` the
    type `{type: "submission_aborted"}` — continuity with what ADR-0024/0025 recorded. `completed` and `ended` carry
    none: nothing went wrong. A Settlement also carries its Submission's Usage, as `usage`: the input, output,
    cache-read and cache-write tokens and the cost, summed over the Submission's model calls, a Compaction summary's
    call included ([ADR-0036](0036-a-turn-compacts-its-own-context-mid-flight.md)). In jr2's engine the cost is pi-ai's,
    from its catalog rates or from the `rates` of a `harness.provider` model
    ([ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)); a model with no rates costs 0.
    `usage.byModel` splits the same Usage by model, with the model specifier as the key, when the Usage is not zero;
    jr2's engine sends one key, the model that the Turn named. `usage` present means that the Usage is known: a
    Submission whose model never answered, or that never ran, carries zeros. `usage` is absent only when the Usage is
    lost: a Submission lost with a restarted Harness, a guest harness's Turn whose usage did not come in time or whose
    withdraw failed
    ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)),
    and a Submission of jr2's engine whose run did not end within 2 s of its sweep. A sweep while jr2's engine runs
    holds the Settlement until the engine's run ends, at most 2 s, so that the answer that the sweep cut counts as far
    as the provider reported it; the cut of a drain releases the hold at once. An answer that a cut ended has only the
    usage that the provider sent before the cut: an `openai-completions` provider sends it in its last chunk, so such an
    answer adds none. The Orchestrator adds each `usage` to the run's record and counts an absent one as not known
    ([ADR-0087](0087-jr2-tells-what-it-does.md)), and the `@model` tier records it for each trial
    ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)). Three more
    optional fields are for the run's record ([ADR-0087](0087-jr2-tells-what-it-does.md)), and the Orchestrator reads
    them. A field out of its shape is left out, and the Settlement is kept: its outcome is what the Agent's Actor acts
    on.
    - `report`: the Workspace's figures (its peak memory and the refusals of its `proxy`), on each Settlement of a
      Sandbox's Harness. The Instance Harness holds no Workspace and sends none. `GET /report` gives the same report,
      and the Instance Harness answers it with 403.
    - `error.provider: { limit }`: the Turn failed on its model provider, and `limit` says whether that was provider
      pressure. In a guest harness, only `proxy`'s count of the Turn's failed calls sets it
      ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)).
    - `error.boot`: on a `harness_restarted` Settlement that a rebuild settled, the id of the new Harness process, so
      the Orchestrator counts one restart once. The cut of a drain has no `boot`: the Harness that cuts is the one that
      stops.
  - **An unknown conversation is 404**, on both views. `POST` creates (that is admission), except an admission with
    `kept: true`, which is 404 (with `kept: false` in the body) on an unknown conversation and creates nothing
    ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)); abort answers `{aborted: false}`. This is
    a deliberate divergence from the stub, which answers every read with an empty stream: the stub is inert by design,
    but a real Harness that answered a lost conversation with silence would park a re-attached `wait` forever. Honesty
    about loss beats an endless poll.
  - **The durability contract is explicit: a conversation lives as long as its Sandbox, and on the Instance Harness as
    long as its run** (ADR-0031). The Harness persists each conversation to a directory as it goes and rebuilds it on
    boot, so a Harness restart inside a living pod keeps it; a Submission in flight at the restart settles `failed`.
    What is durable across a lost pod is Orchestrator-side — the admission ledger and snapshot
    ([ADR-0007](0007-durable-machine-state.md)), `wait`'s reconnect-from-offset, and the kept conversation, which a
    person reads and no Turn continues from ([ADR-0023](0023-the-harness-prints-the-conversation.md)). A conversation
    that is gone surfaces as 404 → fault → workflow policy, the same family as `workspace.lost`. Provider-stream retry
    moves inside the turn: the Harness states 2 retries, and pi-ai runs them (`maxRetries`) — the seat ADR-0016
    delegated to flue's `durability{}`.
  - **[ADR-0013](0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md)'s enabling fact is reproduced
    as explicit code.** Each Submission reads `/agents/<iid>/surface` afresh, on the Orchestrator's listener for
    Harnesses, and presents it to pi as the Menu, so the menu is per-turn with no push channel, no turn index, no second
    port. Menu tools keep the `mcp__jr2__<name>` naming — shipped instructions and the printer's prefix-stripping depend
    on it — though no MCP carries them ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)).
    The retire-the-previous idiom and ADR-0023's 404-chase existed to work around flue API gaps that are gone.
- **The Orchestrator side shrinks.** `harness-client.ts` replaces `flue-client.ts`: a fetch client for the three verbs,
  with `wait` as a long-poll loop from the admitted offset (capped backoff, indefinite reconnect — pod death is
  `workspace.lost`'s job) that resolves on `completed` alone and raises a typed `SettlementFault` on
  `failed`/`ended`/`aborted`/404 (an `ended` reaches only an actor that its own pick already stopped, and a stopped
  actor drops it). `actor.ts` did not change in the move from flue: the port, the admission shape, the nudge loop, and
  the abort ordering stayed as they were. ADR-0024's sweep cause later changed it in two places. The port's `abort`
  takes the cause and the Submission it names, and the Actor's `abandon` reads the cause before its registration goes.

## Considered options

- **Wait for flue 2.0.** Rejected: unreleased, unscheduled, and a rewrite of the surfaces jr2 generates against
  (`defineAgent`, MCP wiring, routing). The structural problems — foreign advisory sessions, no programmatic assembly —
  are architecture, not backlog. Meanwhile the pinned defect erases assistant messages on real abort timings.
- **Fork flue at beta.9.** Rejected: ~17K lines of built output plus a CLI codegen owned to keep seven imported symbols,
  diverging from a codebase whose maintainers are mid-rewrite — the defect fix would have to be backported from a line
  that left. And its durability layer, the one genuinely load-bearing-looking piece, is in-memory as jr2 deploys it.
- **Fresh on pi, new wire.** Rejected: redesigning the protocol throws away the tested contract, the stub, the ledger
  shape, and the mechanics tier for no identified semantic gain. The wire was never the problem; the runtime behind it
  was.
- **Fresh on pi, wire kept** — chosen.
- **A copy of the wire in each package, held equal by the compiler.** Rejected: a test compared each pair of types, so a
  shape that no one added to the test could differ with no error, and each change was made two times.
- **Run every call of a model answer one at a time, in the model's order** (pi's `toolExecution: "sequential"`).
  Rejected. It kept both measured orders. But independent reads of one model answer waited in turn: a model that read
  five files and searched three times in one model answer waited for eight calls, one after the other.
- **Run in order only a model answer that holds a Menu pick** (pi's per-tool `executionMode: "sequential"` on each Menu
  tool), and the other model answers in parallel. Rejected. It is narrower, and independent reads keep their speed. But
  it leaves the race between Working tools: a `write` and the `bash` test run that reads its file. Also, the seam would
  have no rule of its own: the order would be pi's switch on each tool, and another engine would not keep it.
- **Keep jr2's port of pi 0.82.1's Working tools** (their code and texts in jr2, held to pi 0.82.1 by a replay test).
  Rejected: it is a second copy of code that upstream maintains and fixes, and it ages from the day it is ported. Its
  only gain, that a bump cannot move a tool's text, the declaration capture gives as a loud failure instead.
- **Let pi-ai convert a pick's and an MCP tool call's arguments** (pi 1.5's rule, for every schema). Rejected: the
  Machine or the MCP server would get a value that the model did not write, and the printed conversation would show
  another. A Chart could pass by conversion where the model never fixed it.
- **Give `beforeToolCall` the names of the calls ahead of the call in its model answer** (`earlier`), for the first-pick
  rule. Rejected. The list names a call that the engine did not prepare (an unknown tool, invalid arguments), so the
  rule blocked a valid pick behind it. And the position of a call in the list needs the call's id, which a provider can
  leave empty.

## Consequences

- **Deleted**: `packages/orchestrator/harness/` (boot.mjs, the flue project skeleton, the boot build and its readiness
  lag), the printer's loopback client and 404-chase, ADR-0026's foreign-advisory rationale (the decision stands on its
  other leg: the turn-start race), and the "eject to a real flue project" escape hatch — which means the tool contract
  must now be answered, not re-deferred
  ([ADR-0028](0028-what-an-agent-may-do-to-the-workspace-is-part-of-its-definition.md)).
- **Kept verbatim**: the wire, the stub as the mechanics fixture, `AgentRunPort` and the admission ledger, ADR-0024's
  rule, receipt, and ordering, and the credential split — restated in jr2 terms: the Harness's credentials live outside
  the Sandbox (in the `proxy` of its Custodian, ADR-0059, ADR-0084) _because working tools execute in the Sandbox_, so
  the credential-isolation premise survives while `local()` leaves the vocabulary. The one credential that the Harness
  process holds, its own key, is in another pod than the Working tools' children (ADR-0076).
- **The `flue-contract` tier dissolves into the conformance suite.** Its rig — scripted OpenAI-compatible provider, the
  Menu over a real socket to a killable fake Orchestrator, real server — moves into `packages/harness/test/` and runs in
  the default `test` gate: the opt-in-ness existed only because the tier owned a foreign pin and build. Its claims
  become jr2 requirements, with the pinned-defect assertion inverted: an abort mid-stream must **not** erase the
  assistant message. This suite is the first canary for pi bumps; `@kind` (ADR-0038) drives the same turn loop in a real
  pod against a scripted model, and `@model`
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)) against a real one —
  run all three before bumping the pin.
- **The pinning risk moves; it does not vanish.** pi releases often and a minor can break. The pin is exact, a bump is a
  deliberate kit change gated by the conformance suite, and the breaking surface is now the `Agent` loop's hooks,
  pi-ai's provider adapters and pi-coding-agent's tools, Compaction and loaders — not a code generator, a CLI build, and
  a process-global registry. jr2 owns the engine part and `grep`, so a bump cannot move them. A bump can move the rest
  of what the model reads: the declarations and texts of the other Working tools, Compaction's cut, its summary text and
  its rule, which files of the project context load, and the frame of the skills. The declaration capture, the
  conformance suite and `@model` are its canaries. The design accepts three costs for code that upstream maintains: a
  bump can change what the model reads; pi-coding-agent's SDK breaks in minors, and jr2 imports private files of its
  `dist`; and the Harness process holds a larger dependency tree, about 52 MB more memory for Compaction and the tools.
- **Migration is phased behind the wire.** Because both ends speak the same protocol, the image swap and the
  Orchestrator client swap are independent commits, each leaving every tier green; an old Orchestrator drives the new
  image and vice versa. `@flue/*` leaves the repo when the last pin (the retired contract tier) is deleted.
