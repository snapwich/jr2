# A guest harness runs in the Sandbox, and the Harness drives it over the guest agent's stream

Some users want an Agent to work in the loop of a vendor's coding agent, as it does on their laptop: Claude Code with
its own tools, subagents, skills, hooks and compaction. jr2's engine is pi, in the Harness
([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)). The engine seam gives the engine one
model request at a time, with tools that run in the Harness process. A program with an engine of its own does not fit
that seam. Claude Code also wants its tools beside the files, and the files are in the Sandbox. The Harness is in the
Custodian, and it reaches the Sandbox only through the guest agent
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)).

The requirement: an Agent can name a guest harness, and the guest harness runs as its vendor intends. No model key, no
control credential and no MCP token goes into the Sandbox. jr2 still judges each pick, counts what each Turn spends and
prints the conversation. And jr2 states what the guest harness costs in trust.

jr2 does not run a guest harness yet. This ADR is its design, and Claude Code is the first guest harness.

## Decision

- **An Agent names its guest harness in its definition.** The field is
  `guestHarness?: "claude-code" | { name: "claude-code"; extraModels?: "cheaper" | "none" | { haiku?; sonnet?; opus?; fable? } }`.
  With no value, the Agent's engine is in the Harness. The field is identity, not a Dial
  ([ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)): no call site changes it.
  `customize()` can set it or clear it, as it rebinds `model`. A Chart cannot mint an Agent with a guest harness,
  because the Chart grammar has no such field ([ADR-0070](0070-a-machine-lends-its-parts-to-a-chart.md)). A lent Agent
  keeps its own field.
- **jr2 refuses a guest harness that cannot run, before a Turn.** `jr2 check` and `jr2 up` refuse a guest harness on an
  Agent with `workspace: "none"`, which runs on the Instance Harness and has no Sandbox
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)). They refuse it when the Agent's model, or a model
  that `extraModels` names, is not on a provider whose API is Anthropic Messages. They also refuse it when a model of
  `extraModels` is on a provider other than the provider of the Agent's model. At admission, the Harness makes the same
  check for a Dial `model` of the Turn. `jr2 up` names each Agent with a guest harness and states the exception of
  ADR-0076.
- **The program is in the Sandbox Image.** The user installs `claude` in the Sandbox Image, as on any machine
  ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)). jr2 does not deliver it and
  does not copy it. The Harness pins one version of the Claude Agent SDK, and that version supports a range of `claude`
  versions. At the first Turn of a guest harness in a Sandbox, the Harness runs `claude --version` through the guest
  agent. When the program is not there, or its version is outside the range, the Submission fails with a text that names
  the version found and the range. `jr2 up` does not check: it cannot look inside a brought image cheaply.
- **The Harness drives it from the Custodian, over the guest agent's stream.** The Harness runs the Agent SDK
  (`@anthropic-ai/claude-agent-sdk`). The SDK's `spawnClaudeCodeProcess` starts `claude` through the guest agent, in the
  Turn's Worktree, and the SDK speaks to it over its stdin and stdout, which the guest agent carries (ADR-0076). The
  Menu's tools (`mcp__jr2__<event>`) and the Agent's MCP tools
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)) are
  SDK MCP servers in the Harness, and their calls come over the same stream. So no MCP server listens in the Sandbox,
  and no MCP token is there. The Menu is the same Menu: a second presenter over `menu.ts`
  ([ADR-0013](0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md)).
- **A guest harness meets the Submission seam, not the engine seam.** A guest harness makes its own model requests, so
  its Turn is a `RunSubmission` of its own (`runClaudeCodeSubmissionFor`), beside pi's (ADR-0027). The Conversation uses
  the one that the definition names. What a Turn does for the Orchestrator does not change:
  - The Turn part is read last ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)).
  - Only the first pick of a model answer runs, and no call runs after a pick that ended the Turn
    ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)). The Harness reads each model answer on
    the stream, and its Menu server refuses a second pick of one model answer. After a pick that ended the Turn, the
    Harness interrupts the guest harness and refuses each later call.
  - The Runaway watch counts the tool calls that the stream shows, and a trip interrupts the guest harness
    ([ADR-0035](0035-a-runaway-turn-is-ended-rerolled-once-then-a-fault.md)).
  - Steering, notices and a change of the Allowed picks reach the model at a step boundary
    ([ADR-0002](0002-duplex-streaming-actor.md)).
  - The Turn ends with a Settlement.
- **The model is at `model.jr2.internal`, with a token of one Turn.** For each Turn, the Harness makes a random token.
  It gives the token to `proxy` on the loopback, with the Turn's admitted models, and to `claude` as its API key, with
  `ANTHROPIC_BASE_URL=https://model.jr2.internal`. It withdraws the token when the Turn ends. `.internal` is the
  top-level domain for private use, so the name is true and resolves nowhere else. `proxy` serves the route and counts
  the usage ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). A guest harness uses an
  API key only. A Claude subscription (Pro, Max) is out: Anthropic's terms for the Agent SDK let a product authenticate
  with API keys, not with a subscription's login.
- **Each model alias resolves to an admitted model.** Claude Code requests models other than its main model: for
  background tasks, for the Explore and web-fetch subagents, and for each subagent definition that names `haiku`,
  `sonnet`, `opus` or `fable`. The Harness sets the main model (`--model`) and each alias
  (`ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS,FABLE}_MODEL`), and `proxy` admits only those ids for the Turn. A request for
  another id gets a 403 that names the ids that the Turn admits. `extraModels` says what the aliases resolve to:
  - `"cheaper"`, the default: `haiku` resolves to the model of the same provider whose input cost and output cost are
    each at most those of the Turn's model, and whose output cost is the lowest. A model with a cost of 0 has no price.
    So on a provider with no prices, `"cheaper"` is `"none"`. The other aliases resolve to the Turn's model.
  - `"none"`: each alias, and each subagent (`CLAUDE_CODE_SUBAGENT_MODEL` with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`),
    resolves to the Turn's model.
  - A record: each alias that it names resolves to that model, and each other alias to the Turn's model.

  `jr2 up` checks each model that a record names, and the model that `"cheaper"` gives, as it checks the Agent's model
  ([ADR-0019](0019-one-converging-command-against-the-current-context.md)).

- **The `thinkingLevel` Dial is Claude Code's effort.** Thinking cannot be off on the 5.5 models. So `off`, `minimal`
  and `low` run at effort `low`, `medium` at `medium`, `high` at `high`, and `xhigh` at `max`. The printed conversation
  names the effort that ran ([ADR-0023](0023-the-harness-prints-the-conversation.md)).
- **Claude Code runs as its vendor intends.** It reads all of its setting sources (user, project and local): the repo's
  `CLAUDE.md`, skills, subagents, hooks and settings, and the image user's `~/.claude`. A repo's hook runs in the
  Sandbox as Workspace code, which any Agent can run already, so a block of the hook protects nothing. The Harness gives
  a guest harness no project context: the guest harness reads its own (ADR-0062). The Briefing is appended to Claude
  Code's own system prompt (`--append-system-prompt`). Calls beside the model's calls (telemetry, error reports,
  updates) are off. Two things are different from a laptop, both for the seat:
  - **MCP.** `--strict-mcp-config` loads only jr2's SDK MCP servers, and not a repo's `.mcp.json`: the Agent's MCP
    servers are in its definition (ADR-0079).
  - **Tools.** `AskUserQuestion` and `EnterPlanMode` are off, because no person answers them. `WebSearch` is off,
    because it runs on Anthropic's servers, where the Egress list does not apply. `proxy` refuses such a server tool in
    any request, so Workspace code with the Turn's token cannot use one either (ADR-0059). `WebFetch` stays: it fetches
    from the Sandbox, and the Fence decides ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). With
    `workspace: "read"`, `Edit`, `Write` and `NotebookEdit` are off, and `Bash` stays
    ([ADR-0028](0028-what-an-agent-may-do-to-the-workspace-is-part-of-its-definition.md)).

  jr2's settings are at the flag tier (`--model`, `--settings`), so a settings file of the repo cannot change the model
  host or a Dial.

- **The record comes from the stream, and the usage comes from `proxy`.** The Harness prints the conversation and keeps
  the history from the stream (ADR-0023). The stream comes from a process beside Workspace code, so jr2 marks the
  printed conversation and the history as data of the Sandbox. The usage of the Settlement comes from `proxy`, which jr2
  trusts. Claude Code keeps its session, its engine part, in the Sandbox under the image user's `~/.claude`. Each
  conversation has one project folder there (`CLAUDE_CODE_PROJECT_DIR_NAME`), whatever the Turn's `cwd`. The Harness
  keeps the session's id, and the next Submission of the conversation resumes the session. The Harness sets
  `CLAUDE_CONFIG_DIR` to the image user's `~/.claude` in the env that it starts `claude` with, because Claude Code reads
  `CLAUDE_CODE_PROJECT_DIR_NAME` only with it, and reads neither from a settings file.
- **The session survives a restart of the Sandbox's container.** A kernel kill of the container, or a new pod, resets
  each file outside the Sandbox's volumes, the session too
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)). So at the end of each Turn, the Harness
  copies the session's file (`<session-id>.jsonl`) into the Custodian, as bytes that it does not read: Claude Code's
  format is its own. Before a resume, when the file is not in the Sandbox, the Harness puts the copy back through the
  guest agent. A restart in the middle of a Turn so resumes from the end of the last Turn, with the text that the
  machine restarted. A kill of the guard does not end the guest harness, and a guest harness that ends in a Turn is
  resumed once (ADR-0061).
- **Claude Code compacts its own context.** jr2's Compaction
  ([ADR-0036](0036-a-turn-compacts-its-own-context-mid-flight.md)) is for the engine in the Harness.

## Considered options

- **Claude Code in the Custodian, with its tools off and jr2's Working tools as MCP tools.** Rejected: that is not the
  vendor's loop. Also, a repo's hooks and skills would run in the pod that holds the keys, or not run.
- **The program from a Kit image, mounted as an `image` volume.** It copied nothing, and each Sandbox on a node read one
  set of pages. Rejected: it made Kubernetes 1.35 and containerd 2.1 the floor of each Agent with a guest harness. jr2
  would also give out a program under Anthropic's terms, and the program's C library had to suit each image. A program
  in the Sandbox Image's layers is not copied either.
- **An init container that copies the program.** Rejected on measurement (2026-09-27, home-lab Sandbox node, 4 cores,
  with jr2's runtime of 272 MB in 18k files): the cost of the copy grows with how many pods start on the node together,
  3 s for one pod, a 37 s median for 20 at once and 46 s for 40, where an `image` volume took a 3.0 s median for the
  same 20. It also charges the copy to every pod.
- **A strict Claude Code: user settings only, with the repo's hooks and settings blocked.** Rejected: a hook is
  Workspace code, which any Agent can run. The block protects nothing, and Claude Code then works differently from a
  laptop.
- **An `engine` field (`engine?: "pi" | "claude-code"`).** Rejected: pi is the engine of the Harness either way, and
  Claude Code is a program with an engine of its own. The Agent names the program.
- **One model for each Turn.** Rejected: background tasks, Explore and each subagent then run at the price of the main
  model.
- **A list of extra models.** Rejected: a list does not say which alias resolves to which model, and a guess from the
  model's id fails on a gateway that has ids of its own.
- **One model request at a time on `proxy`.** Rejected: background subagents run at the same time (up to 20 by default),
  and they would wait in turn.
- **`WebFetch` off.** Rejected: a refusal of the Fence is clear and final, and a tool that is missing is a sign of
  mediation in the Sandbox.

## Consequences

- **Workspace code can act as the Agent while its Turn is open.** It can write on the guest harness's stream and spend
  the model key through the Turn's token (ADR-0076, ADR-0059). An Agent whose pick must be its own, a reviewer above
  all, has no guest harness.
- **Each Sandbox Image of an Agent with a guest harness holds `claude`.** An image without it fails at the first Turn,
  with a clear text. A bump of the pinned SDK can move the range of `claude` versions, and an image with an older
  `claude` then fails in the same way.
- **No Kubernetes floor beyond the Workspace's own** (1.33, ADR-0037).
- **The guest harness's tools do not cross to the Custodian.** Only its model calls, its Menu calls and its MCP calls
  leave the Sandbox.
- **A change to what a guest harness reads runs the `@model` tier**
  ([ADR-0066](0066-a-model-tier-runs-a-real-model-and-a-change-to-what-it-reads-runs-the-tier.md)): its settings, its
  tools, its Menu presenter, the Briefing and the effort map.
