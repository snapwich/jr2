# A guest harness runs in the Sandbox, and the Harness drives it over the guest agent's stream

Some users want an Agent to work in the loop of a vendor's coding agent, as it does on their laptop: Claude Code with
its own tools, subagents, skills, hooks and compaction. jr2's engine is pi, in the Harness
([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)). The engine seam gives the engine one
model request at a time, with tools that run in the Harness process. A program with an engine of its own does not fit
that seam. Claude Code also wants its tools beside the files, and the files are in the Sandbox. The Harness is in the
Custodian, and it reaches the Sandbox only through the guest agent
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)).

The requirement: an Agent can name a guest harness, and the guest harness runs as its vendor intends. No model key, no
control credential and no MCP token goes into the Sandbox. jr2 still judges each pick, counts the Usage of each Turn and
prints the conversation. And jr2 states what the guest harness costs in trust.

Claude Code is the one guest harness that jr2 runs.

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
  `extraModels` is on a provider other than the provider of the Agent's model. For the API of a model, they read pi's
  catalog at the Harness's pin, which the CLI holds as plain data. At admission, the Harness makes the same check for a
  Dial `model` of the Turn. `jr2 up` names each Agent with a guest harness and states the exception of ADR-0076.
- **The program is in the Sandbox Image.** The user installs `claude` in the Sandbox Image, as on any machine
  ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)). jr2 does not deliver it and
  does not copy it. The Harness pins one version of the Claude Agent SDK, and that version supports a range of `claude`
  versions. The SDK states the lowest version of `claude` for each protocol feature that it uses. The range starts at
  the highest of these that jr2 uses, and ends below the next major version. At the first Turn of a guest harness in a
  Sandbox, the Harness runs `claude --version` through the guest agent. When the program is not there, or its version is
  outside the range, the Submission fails with a text that names the version found and the range. `jr2 up` does not
  check: it cannot look inside a brought image cheaply.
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
  - The Turn part is read last ([ADR-0062](0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md)). The one
    exception is the first request after a Turn that ended in the middle of a model answer's calls: there Claude Code
    puts its note of the stop after the prompt (below).
  - Only the first pick of a model answer runs, and no call runs after a pick that ended the Turn
    ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)). The Harness reads each model answer on
    the stream, and refuses a second pick of one model answer. After a pick that ended the Turn, the Harness refuses
    each later call, and the guest harness stops (below). A call of a Menu or MCP tool whose arguments its schema
    refuses is refused too, with pi's text, before it counts as a pick: pi also checks the arguments before its hook.
    Claude Code asks the Harness before each call (a `PreToolUse` hook), and the Harness decides the call there, in the
    order of the calls. The SDK MCP server answers a refused Menu or MCP call with the refusal as the call's error
    result, so the model reads jr2's text with no change. A refused call of Claude Code's own tools (`Bash`, `Edit` and
    the others) is refused by the hook, and Claude Code frames the reason: the model reads
    `PreToolUse:<tool> hook error: <reason>`. Claude Code has no other way for its host to refuse its own tool, and the
    frame is one that a hook of the repo also makes, so it is a fact of Claude Code, not a sign of jr2. Claude Code
    gives the MCP tools to its subagents too, so a subagent can pick from the Menu, and the same rules judge its picks.
    No person answers a permission prompt in a Sandbox, so the Harness allows each call that Claude Code would ask a
    person about.
  - The Runaway watch counts each call of a Menu or MCP tool in the SDK MCP server, which each such call passes, and
    each call of Claude Code's own tools that the stream shows. A trip ends the Turn
    ([ADR-0035](0035-a-runaway-turn-is-ended-rerolled-once-then-a-fault.md)). The stream and the calls come from the
    Sandbox, and Workspace code can write into the stdout pipe of `claude`, so the server, not the stream, is the source
    for the calls that it serves: a call that the stream never showed is counted and printed too. A decision of the
    `PreToolUse` hook is kept by the id and the name of its call.
  - Steering, notices and a change of the Allowed picks reach the model at a step boundary
    ([ADR-0002](0002-duplex-streaming-actor.md)). The Harness gives them as a hook's added context: once after all the
    tool calls of a model answer, also refused ones (`PostToolBatch`), or, after a model answer with no tool call, as
    the reason to go on (`Stop`). Claude Code frames the text, and the model reads it last in its next request: after
    the tool results, a system message `PostToolBatch hook additional context: <text>`, which Claude Code ends with its
    own note of the tokens that are left (`<total_tokens>`); after a model answer with no tool call, a user message
    `<system-reminder>` `Stop hook additional context: <text>` `</system-reminder>`. So, after the tool results, the
    model reads jr2's text, and after it only Claude Code's own note of the tokens. The SDK has a second way to put a
    text between two model requests: a streamed user message with the priority `next`. The Harness does not use it,
    because Claude Code frames that message as `The user sent a new message while you were working: <text>`. That is
    false for a restatement of the Allowed picks and for a notice, which come from the machine, not from a user. A hook
    of the repo makes the same frames as jr2's hooks, so they are a fact of Claude Code, not a sign of jr2.
  - **A Turn ends with no interrupt.** A pick that ended the Turn, a trip of the Runaway watch, the abort of the
    Submission and the cut of a drain each end the Turn in the same way. The Harness refuses each later call of the
    model answer, and the `PostToolBatch` hook of that model answer stops the guest harness (`continue: false`, with the
    `stopReason` `Your previous turn ended.`). A subagent stops at its own step boundary in the same way, so its `Agent`
    call gives its result, and the model answer of that call stops too. Claude Code keeps each result of the model
    answer in its session as it was, and sends the query's result. An interrupt does not keep the results: Claude Code
    replaces the result of each call of the model answer that is in flight with
    `The user doesn't want to proceed with this tool use. The tool use was rejected ... STOP what you are doing and wait for the user ...`,
    and adds `[Request interrupted by user for tool use]`. That text is false for a pick that the workflow took, and it
    is a sign of mediation (ADR-0076). So the Harness interrupts only a guest harness that did not stop within a grace
    of 5 s. In the next Submission, the model reads each result of the last model answer, then the new prompt, then
    `PostToolBatch hook stopped continuation: Your previous turn ended.`, after each end:
    - **A pick that ended the Turn:** the pick's receipt, which says that the turn is over, and
      `This call did not run: a pick before it in your answer ended your turn.` for each later call. When the
      Orchestrator's sweep comes before the receipt, the pick gets `menu.ts`'s text that its answer went unread. For a
      pick of a subagent, the model reads the hand-back of the `Agent` call, which has no receipt.
    - **A trip:** the call that tripped the watch, and each call after it, refused with the reason of the trip
      (`PreToolUse:<tool> hook error: repeated an identical tool call 4 times`, or the MCP server's text). A call of the
      same model answer that Claude Code started before the stream showed the call that tripped can run, and the model
      reads its result.
    - **An abort:** a pick that waited for its answer gets `menu.ts`'s text that its answer went unread, and each later
      call `This call did not run: your turn ended before it started.`
    - **A cut:** the cut pick gets the text that the next Harness gives a cut call in pi's history
      ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)): the pick reached the workflow, and its result
      comes in the next message. The Turn that was cut gives it, because the result is in Claude Code's session, which
      the Harness does not edit.

    An abort or a trip that comes while the model writes its answer, or while a long call runs, waits for the grace.
    Then the Harness interrupts the guest harness, and the model reads Claude Code's text of the interrupt for that
    model answer. A pick of a subagent while a sibling subagent of the same model answer runs a long call comes to the
    interrupt in the same way, and the sibling's `Agent` call gets the text of the interrupt.

    The query's first result ends the Turn for the stream. The Harness withdraws the token and closes the input of
    `claude`. A message that comes after the result is not the Turn's: the Harness does not record it, print it or fail
    the Submission with it, its hooks add nothing, and it refuses each call. A `claude` that does not exit within the
    grace after the result is ended. So nothing that runs after the model stops holds the Turn, the conversation or the
    Submissions behind it. A success result that comes before the model answered the prompt does not end the Turn: a
    resumed `claude` sends one, before its answer, for a task that the end of its earlier process stopped (claude
    2.1.346).

  - The Turn ends with a Settlement. Its usage is known only when `proxy` answers the withdraw of the token, and the
    Orchestrator's sweep, or the cut of a drain ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)), can
    come before that. So a swept or cut Submission of a guest harness settles when the Turn has its usage, at most 20 s
    after the sweep or the cut. The 20 s are the grace (5 s) in which the guest harness can stop at the step boundary,
    then the withdraw (at most 10 s for all its tries, so its first try waits longer than `proxy`'s drain of the Turn's
    requests, at most 5 s), and a margin of 5 s. A shorter hold would settle a Turn that an abort stopped in the middle
    of a model answer without its usage. On a sweep, jr2's engine holds its Settlement too, at most 2 s, until its run
    ended ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)): it reports the usage of each
    model answer when it comes. At the cut, the cut pick gets its answer, the guest harness stops, and the Turn
    withdraws its token.

- **The model is at `model.jr2.internal`, with a token of one Turn.** For each Turn, the Harness makes a random token.
  It gives the token to `proxy` on the loopback, with the Turn's admitted models, and to `claude` as its API key, with
  `ANTHROPIC_BASE_URL=https://model.jr2.internal`. It withdraws the token when the Turn ends: at the result of the
  query, or, when the guest harness did not stop within the grace, before the interrupt. It waits for the withdraw
  before it closes the input of `claude` or ends the process, so nothing spends while the process ends: at the result
  until `proxy` answers, and on the way of the interrupt at most a grace. When `claude` ends in the middle of a Turn,
  the token stays for the resume, and the Harness withdraws it when the Turn ends. When no resume follows, the Harness
  withdraws the token before it waits on the process. Each wait for the exit of a process that the Harness killed is
  bounded: the guest agent sends `exit` only when the pipes of the process were quiet, so a process outside the killed
  group that writes into the pipe keeps `exit` away. 5 s after SIGKILL, the Harness reads the process's stream no more,
  and the Turn, the tool call or the step goes on as for a process that ended. A restart of the Harness's container ends
  its Turns, and `proxy` does not restart with it. So the Harness of a Sandbox's Custodian withdraws each token that
  `proxy` holds when it starts, before it admits a Turn (`DELETE /_jr2/guest-turns`). `proxy` answers the usage of each
  Turn that it withdrew, and the Harness writes each to its log (`action=left-turn`). The Settlement of a Turn whose
  usage did not come (a restart of the Harness, or of `proxy`, which loses its counts) has no `usage`, and its
  `usageUnknown` says why; `proxy` writes the count of each answer to its log as it counts it. Kubernetes sends SIGTERM
  to each container of the Custodian's pod at once, for example when the Workspace ends after the Turn's terminal pick.
  The Turn withdraws its token when the guest harness stops at the step boundary, at most a grace after the Turn ends,
  so `proxy` serves on while a token is live: the Turn's model calls and the withdraw, at most 25 s, within the pod's
  grace of 30 s. It registers no new token then. A `proxy` that stopped at once would lose the usage of the last Turn of
  each Workspace. `.internal` is the top-level domain for private use, so the name is true and resolves nowhere else.
  `proxy` serves the route and counts the usage
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). A guest harness uses an API key
  only. A Claude subscription (Pro, Max) is out: Anthropic's terms for the Agent SDK let a product authenticate with API
  keys, not with a subscription's login.
- **Each model alias resolves to an admitted model.** Claude Code requests models other than its main model: for its own
  small requests beside the conversation (among them the summary of a page that `WebFetch` read), and for each subagent
  definition that names `haiku`, `sonnet`, `opus` or `fable`. The Harness sets the main model (`--model`) and each alias
  (`ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS,FABLE}_MODEL`), and `proxy` admits only those ids for the Turn. A request for
  another id gets a 403 that names the ids that the Turn admits. `extraModels` says what the aliases resolve to:
  - `"cheaper"`, the default: `haiku` resolves to the model of the same provider whose input cost and output cost are
    each at most those of the Turn's model, and whose output cost is the lowest. Only a model on Anthropic Messages is a
    candidate. On equal output costs, the lower input cost wins, then the first id; a model of the same price as the
    Turn's model does not replace it. A model with a cost of 0 has no price. So on a provider with no prices,
    `"cheaper"` is `"none"`. The other aliases resolve to the Turn's model.
  - `"none"`: each alias, and each subagent (`CLAUDE_CODE_SUBAGENT_MODEL` with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`),
    resolves to the Turn's model.
  - A record: each alias that it names resolves to that model, and each other alias to the Turn's model.

  With `"cheaper"` or a record, no model is forced on a subagent: `CLAUDE_CODE_SUBAGENT_MODEL` is empty and
  `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is `0`, so Claude Code chooses the model of each subagent by the alias that its
  definition names. `ANTHROPIC_SMALL_FAST_MODEL`, the model of Claude Code's own small requests, is empty, so the
  `haiku` alias chooses it. Each of these values is in the env and at the flag tier. Without these values, a repo's
  value of one of these variables moves those requests to another model that the Turn admits (measured with claude
  2.1.346).

  `jr2 up` checks each model that a record names, and the model that `"cheaper"` gives, as it checks the Agent's model
  ([ADR-0019](0019-one-converging-command-against-the-current-context.md)).

- **The `thinkingLevel` Dial is Claude Code's effort.** Claude Code's effort has no level that turns thinking off. So
  `off`, `minimal` and `low` run at effort `low`, `medium` at `medium`, `high` at `high`, and `xhigh` at `max`. The
  Harness gives the effort as `--effort` and as `CLAUDE_CODE_EFFORT_LEVEL`, and each variable of `claude` that changes
  thinking or the effort is off: `CLAUDE_CODE_DISABLE_THINKING`, `CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING` and
  `DISABLE_INTERLEAVED_THINKING` are `0`, and `MAX_THINKING_TOKENS` and `CLAUDE_CODE_EXTRA_BODY` are empty. An extra
  body can set `output_config.effort` or `thinking` in each request. The setting `maxEffortLevel` of the image user or
  the repo can lower the effort, and jr2 cannot raise it again: across settings files the lowest value wins, also above
  the flag tier. The printed conversation names the effort that jr2 asked for
  ([ADR-0023](0023-the-harness-prints-the-conversation.md)).
- **Claude Code runs as its vendor intends.** It reads all of its setting sources (user, project and local): the repo's
  `CLAUDE.md`, skills, subagents, hooks and settings, and the image user's `~/.claude`. A repo's hook runs in the
  Sandbox as Workspace code, which any Agent can run already, so a block of the hook protects nothing. The Harness gives
  a guest harness no project context: the guest harness reads its own (ADR-0062). The Briefing is appended to Claude
  Code's own system prompt: the SDK sends it in its first request, as it sends the settings. Calls beside the model's
  calls (telemetry, error reports, updates, surveys) are off (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
  `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY`). So is
  the question that `WebFetch` asks `api.anthropic.com` about each domain before it fetches (the setting
  `skipWebFetchPreflight`): the first variable does not turn it off, and without the setting `WebFetch` fails for each
  URL where the Egress list does not hold `api.anthropic.com`. The Harness starts `claude` with the Sandbox's env and
  jr2's variables. Each variable of `claude` that sends the model calls to another provider, through a socket, or with
  another login is off, in that env and at the flag tier: each `CLAUDE_CODE_USE_<provider>` is `0`, and
  `ANTHROPIC_UNIX_SOCKET`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and the variables of the other logins are
  empty. Two things are different from a laptop, both for the seat:
  - **MCP.** `--strict-mcp-config` loads only jr2's SDK MCP servers, and not a repo's `.mcp.json`: the Agent's MCP
    servers are in its definition (ADR-0079).
  - **Tools.** `AskUserQuestion` and `EnterPlanMode` are off, because no person answers them. `ScheduleWakeup`,
    `CronCreate`, `CronDelete`, `CronList`, `Monitor` and `Workflow` are off, because their work needs the session to go
    on after the Turn ends, and nothing resumes it then (`Workflow` runs in the background also when the background
    tasks are off). For the same reason, the background tasks are off (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, in the
    env and at the flag tier): `Bash` and `Agent` have no `run_in_background`, and a subagent runs in the call of its
    `Agent` tool. The subagents of one model answer still run at the same time. With a background task, Claude Code
    sends the query's result while the task runs, does not exit, and, when the task ends, starts a turn of its own on a
    token that the Turn withdrew (measured with claude 2.1.346 and a fake Messages server). `WebSearch` is off, because
    it runs on Anthropic's servers, where the Egress list does not apply. `proxy` refuses such a server tool in any
    request, and each other server tool that reaches the network, runs code or runs another model on Anthropic's servers
    (`web_fetch`, `mcp_toolset`, `code_execution`, `advisor`, by prefix). It also refuses a content block whose source
    is a URL or a stored file, a `container_upload` block, and the top-level `fallbacks`, `container` and a `speed`
    other than `"standard"`. So Workspace code with the Turn's token cannot use one either (ADR-0059). `WebFetch` stays:
    it fetches from the Sandbox, and the Fence decides
    ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). With `workspace: "read"`, `Edit`, `Write` and
    `NotebookEdit` are off, and `Bash` stays
    ([ADR-0028](0028-what-an-agent-may-do-to-the-workspace-is-part-of-its-definition.md)).

  jr2's settings are at the flag tier (`--model`, `--effort`, and the settings that the SDK sends in its first request,
  which Claude Code applies as `--settings`). Claude Code applies the `env` of each settings source to its own env, and
  the flag tier is above the user, project and local tiers. So a settings file of the user or the repo cannot change the
  model host, turn on another route of the model calls, or change the model of the conversation, of a subagent or of the
  small requests. It cannot raise the effort or turn thinking off, but its `maxEffortLevel` can lower the effort
  (above). It cannot run a command for the key: `apiKeyHelper` is empty at the flag tier, so Claude Code runs no helper,
  and the Turn's token is the key (with a helper, claude 2.1.346 sends the helper's value as a bearer token beside it).
  It cannot turn on fast mode, which asks for a faster model at a higher price: `fastMode` is `false` at the flag tier,
  until jr2 has a Dial for it, and `proxy` refuses a request with `speed: "fast"`. A test of claude 2.1.353 against a
  local Messages server saw no `speed` with a project's `fastMode: true`, so this pin is a guard for a later `claude`,
  not a measured change. It cannot send another id in place of a model of the Turn: `modelOverrides` at the flag tier
  names each model of the Turn as itself. With a project's `modelOverrides`, claude 2.1.353 sent the other id, which
  `proxy` refuses, so each Turn of that repo would fail; Claude Code merges the map across the tiers by key, so an empty
  map pins nothing. `advisorModel` is not pinned: with it in a project's file, claude 2.1.353 sent no `advisor` tool to
  a local Messages server, and `proxy` refuses that tool type if a later `claude` sends it. `alwaysThinkingEnabled` is
  not pinned either. The other keys of a settings file that change a request stay open: `proxy`'s check of the request
  is the boundary for them. A managed settings file is above the flag tier; it is part of the Sandbox Image, as `claude`
  is.

- **The record comes from the stream, and the usage comes from `proxy`.** The Harness prints the conversation and keeps
  the history from the stream (ADR-0023), and prints each Menu and MCP call, with its answer, when it reaches its SDK
  MCP server. The stream is data of the Sandbox. The Harness checks the shape of each message and drops one that does
  not fit. The Harness reads no tool result from the stream, and a line that holds a tool result can be large: `claude`
  prints the result two times in its line, so a Read of a PDF of 20 MB makes a line of about 54 MB. Thus a filter before
  the Agent SDK puts a short text (`[jr2: a string of <n> bytes is not kept]`) in place of each JSON string of more than
  4 MiB. The model never reads that text: `claude` makes each request from its own state. After the filter, a line has
  at most 16 MiB, and before it at most 128 MiB, so a string with no end also stops. A longer line ends `claude`, and
  the Turn fails with that reason, with no resume. The filter holds at most one string of 4 MiB, for any input. When the
  SDK does not read, the Harness pauses the output of `claude`, and it holds at most 16 MiB of what still comes. More
  than that comes only from a guest agent that does not obey the pause, and it ends `claude` and the Turn in the same
  way. The Harness keeps at most 8 MiB of the record of one Turn and 4096 tool calls and decisions: a Turn above that
  fails as a Runaway ([ADR-0035](0035-a-runaway-turn-is-ended-rerolled-once-then-a-fault.md)). What passes through has
  no bound. After the Turn is no longer live, it keeps nothing more of the stream. The stream comes from a process
  beside Workspace code, so the printed conversation says so: each Turn starts with a `[guest harness]` line, which
  names the version of `claude`, the model and the effort, and says that the lines of the Turn come from a program in
  the Sandbox. The history has no mark of its own: its entries have one shape for each Turn (ADR-0027), and the Agent's
  definition names the guest harness. The usage of the Settlement comes from `proxy`, which jr2 trusts. `proxy` counts
  by model id, and only for the Turn's admitted ids. The Harness prices each count at pi's catalog rates of its model
  and splits the Usage by model in `usage.byModel`: each id under `<provider>/<id>` of its model among the Turn's
  models, so the cheaper model that the Turn's Claude Code calls for its own small requests has a key of its own, and an
  id that is not one of them under `other`, at a cost of 0. A guest harness never runs on `harness.provider`, so `rates`
  ([ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)) never prices it. The Settlement's
  `provider` comes from `proxy` too. It says that the Turn failed on its model provider: `proxy`'s answer to the
  withdraw of the token (`DELETE /_jr2/guest-turns/<id>`) gives `failed`, its counts of the Turn's calls that failed
  upstream, and the Harness sets `provider` only when a count is above 0 ([ADR-0087](0087-jr2-tells-what-it-does.md)).
  The text of the failure comes from the Sandbox, so it is never the source. Claude Code keeps its session, its engine
  part, in the Sandbox under the image user's `~/.claude`. Each conversation has one project folder there
  (`CLAUDE_CODE_PROJECT_DIR_NAME`), whatever the Turn's `cwd`. The Harness keeps the session's id, and the next
  Submission of the conversation resumes the session. The Harness sets `CLAUDE_CONFIG_DIR` to the image user's
  `~/.claude` in the env that it starts `claude` with, because Claude Code reads `CLAUDE_CODE_PROJECT_DIR_NAME` only
  with it, and reads neither from a settings file.
- **The session survives the loss of its file in the Sandbox.** The session's file is under the seat's HOME, and when
  the file is lost depends on the seat
  ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)). An image that declares a user
  keeps that user's HOME in the container's own files: a restart of the Sandbox's container (a kernel kill of the
  container on the node's kernel, for example) loses the file, and so does a new pod
  ([ADR-0061](0061-a-memory-kill-ends-the-agents-processes-not-the-sandbox.md)). A built image that declares no user
  runs the fallback seat, whose HOME, `/home/jr2`, is an emptyDir volume of the pod: a restart of the container keeps
  the file, and only a new pod loses it. So at the end of each Turn, the Harness copies the session's file
  (`<session-id>.jsonl`) into the Custodian, as bytes that it does not read: Claude Code's format is its own. Before a
  resume, when the file is not in the Sandbox, the Harness puts the copy back through the guest agent. Each copy is a
  stream, so the Harness holds a few windows of the file and never all of it: its container is small, and the Turns of
  several Agents can copy at the same time. For a session file above 64 MiB, the Harness says so in its log and keeps no
  copy, not the copy of an earlier Turn: a resume from that copy would lose the later Turns and not say so. A loss of
  the file then loses that session, and the Turn starts a new one. A kill of the guard does not end the guest harness,
  unless the guest harness itself holds the memory: when the usage stays at or above the guard's line after the other
  processes are killed, the guard kills it too, before the kernel kills (on the node's kernel, a kernel kill ends the
  whole container) (ADR-0061). A guest harness that ends in a Turn is resumed once, with the text that the machine
  restarted. When the session in the Sandbox holds the Turn's prompt, the model reads that text and the Allowed picks of
  now. When it does not (the Harness put back the copy of the end of the last Turn, there is no session, or `claude`
  ended before the model answered), the model reads that text and the Turn's prompt again.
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
- **One model for each Turn.** Rejected: Claude Code's own small requests and each subagent then run at the price of the
  main model.
- **A list of extra models.** Rejected: a list does not say which alias resolves to which model, and a guess from the
  model's id fails on a gateway that has ids of its own.
- **One model request at a time on `proxy`.** Rejected: the subagents of one model answer run at the same time, and they
  would wait in turn.
- **`WebFetch` off.** Rejected: a refusal of the Fence is clear and final, and a tool that is missing is a sign of
  mediation in the Sandbox.
- **Withdraw the token at once at a sweep or a cut, with no grace.** The hold of the Settlement is then shorter.
  Rejected: the withdraw cuts a model answer in flight, whose output `proxy` then counts as its `max_tokens`, and it
  puts an API error in the session that the next Turn reads.
- **Interrupt the guest harness at each end of the Turn.** It stops a long call or a long model answer at once.
  Rejected: Claude Code replaces the result of each call in flight with a text that says that the user rejected it, and
  the next Submission reads that text in place of a pick's receipt (measured with claude 2.1.346 and a fake Messages
  server). The `PostToolBatch` hook stops it at the step boundary and keeps each result; the interrupt stays as the
  fallback after a grace.
- **Background tasks on, and the Turn waits until each one ends.** A background `Agent` is Claude Code's default.
  Rejected: a task that does not end (a server, a watcher) holds the Turn, the conversation and each Submission behind
  it with no bound. Also, the task's end starts a turn of Claude Code's own, which is not a Submission of the workflow.
- **Background tasks on, and the Turn ends at the result.** Rejected: the task ends with the process, and its work is
  lost. At the resume, Claude Code tells the model that the task did not finish, and it sends a success result before it
  answers the new prompt (measured with claude 2.1.346 and a fake Messages server).
- **Steering, notices and the Allowed picks as a streamed user message (priority `next`).** Rejected: Claude Code frames
  it as `The user sent a new message while you were working`, which is false for a text of the machine. The hooks give
  the same text in a frame that names the hook.
- **A bound of 16 MiB on each line of the stream, with no filter.** Rejected: a legal line holds a tool result two
  times, so a whole Read of a PDF of about 6 MB to 20 MB failed the Turn (measured with claude 2.1.353: a PDF of 13 MB
  made a line of 36.4 MB). A larger bound alone lets the Agent SDK hold each such line in several copies.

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
  tools, its Menu presenter, the hooks that give jr2's texts and their frames, how a Turn ends and the `stopReason`, the
  Briefing and the effort map.
