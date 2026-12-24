---
title: Run an Agent in Claude Code
description: Give an Agent Claude Code as its guest harness, which runs each Turn of the Agent in its Sandbox.
---

Give an [Agent](../reference/glossary.md#agent) Claude Code as its
[guest harness](../reference/glossary.md#guest-harness), so that Claude Code runs each
[Turn](../reference/glossary.md#turn) of the Agent in its [Sandbox](../reference/glossary.md#sandbox).

Claude Code then works in its own loop, with its own tools, subagents, skills, hooks and compaction, as on your
computer. The [Harness](../reference/glossary.md#harness) starts `claude` in the Sandbox and drives it. The Agent still
acts on the run only with its picks from the [Menu](../reference/glossary.md#menu), and the
[Machine](../reference/glossary.md#machine) still decides what each pick does.

In this [Workflow](../reference/glossary.md#workflow), Claude Code fixes the tests of a
[Repo](../reference/glossary.md#repo). A Menu-only checker, with no guest harness, reads the summary of the fix. Save
the Dockerfile as `workflows/claude-code/Dockerfile` in your [Instance](../reference/glossary.md#instance):

<<< @/examples/guides/run-an-agent-in-claude-code/workflows/claude-code/Dockerfile{dockerfile}

Save the Workflow as `workflows/fix.ts`:

<<< @/examples/guides/run-an-agent-in-claude-code/workflows/fix.ts

The Agents use a model of the `anthropic` provider. `jr2.config.ts` holds its key, as
[Connect a model](../get-started/connect-a-model.md) tells:

<<< @/examples/shared/anthropic/jr2.config.ts

Run [`jr2 up`](../reference/cli.md#up). It builds the image, and checks each model of the guest harness. Then start a
run. `<branch>` is the branch of the Repo that the coder fixes:

```sh
jr2 run fix --input '{"branch":"<branch>"}'
```

## Put claude in the Sandbox Image

jr2 does not deliver Claude Code. Install `claude` in the [Sandbox Image](../reference/glossary.md#sandbox-image), on
the `PATH` of its user, as on each other computer. The example installs the npm package `@anthropic-ai/claude-code` at a
fixed version. Then each build of the image gets the same `claude`.

jr2 supports `claude` 2.1.327 or newer, below 3.0.0. At the first Turn of a guest harness in a Sandbox, the Harness runs
`claude --version` in the Sandbox. When the image has no `claude`, or has a version outside that range, the Turn fails
before the model gets a request. `jr2 up` does not look inside the image. [Rules](#rules) gives each text.

The image is yours, and the rest of [Add tools to the Sandbox](add-tools-to-the-sandbox.md) applies to it. To give each
[Workspace](../reference/glossary.md#workspace) Claude Code, install it in `images/default/Dockerfile` in place of a
folder of its own.

Claude Code reads the home of the image's user, as on your computer: `~/.claude` holds the user settings, `CLAUDE.md`,
the skills and the subagents of that user. Claude Code also keeps its session there. Put in the image only the files
that you want each Agent of the Sandbox to read. To put files in `~/.claude`, set a `USER` with its own `HOME` in the
image. An image with no `USER` runs as uid 1000, with an empty `HOME` at `/home/jr2`. Thus Claude Code does not see the
`~/.claude` files of such an image (see [Add tools to the Sandbox](add-tools-to-the-sandbox.md)).

## Set the field

The [`guestHarness`](../reference/authoring-surface/type-agentdefinition.md) field of the definition names the guest
harness. It takes one of these values:

- `"claude-code"`: Claude Code, with the default `extraModels`.
- `{ name: "claude-code", extraModels }`: Claude Code, with the models that it can use beside the Turn's model.

With no `guestHarness`, jr2's [engine](../reference/glossary.md#engine) runs the Turns in the Harness. The field is a
part of the Agent's identity: a Turn cannot set it. A Machine that you get from a package takes it from
[`customize()`](../reference/authoring-surface/customize.md), as it takes a model. For example,
`agents: { coder: { guestHarness: "claude-code" } }` in the `customize()` of `task` gives its coder Claude Code. Bind
the [Open](../reference/glossary.md#open) parts of `task` too, such as the model of the coder and the url of the Repo.
[Bind a shipped Machine's Open parts](bind-open-parts.md) tells how. `guestHarness: undefined` removes the guest
harness. A [Chart](../reference/glossary.md#chart) cannot make an Agent with a guest harness.

A guest harness runs in the Agent's Sandbox. Thus the Agent has `workspace: "write"` or `"read"`, and a state invokes it
in the body of a [`workspace()`](../reference/authoring-surface/workspace.md). A Menu-only Agent has no Sandbox, so it
cannot have a guest harness.

Give no guest harness to an Agent whose pick must be its own, such as a reviewer. Claude Code runs beside
[Workspace code](../reference/glossary.md#workspace-code), as the same user. While its Turn is open, Workspace code can
act as the Agent. It can deliver a pick of the Turn's [Allowed picks](../reference/glossary.md#allowed-picks), and it
can spend the model key through the Turn's token. In the example, the checker has no guest harness for this reason.
`jr2 up` names each Agent with a guest harness at each converge, and gives this warning.

### The extra models

Claude Code asks for other models by alias: `haiku`, `sonnet`, `opus` and `fable`. It uses them for its own small
requests, such as the summary of a page that `WebFetch` read. It also uses them for each subagent whose definition names
an alias. The Harness sets each alias to a model. A Turn can use only the Turn's model and the models of the aliases.
`extraModels` sets the aliases:

- `"cheaper"`, the default: `haiku` is a model of the same provider. Its input cost and its output cost are each at most
  those of the Turn's model, and its output cost is the lowest. Each other alias is the Turn's model. On a provider with
  no prices, each alias is the Turn's model. This model can be an older model of the provider. The provider preflight of
  `jr2 up` prints the model that it chose.
- `"none"`: each alias, and each subagent, uses the Turn's model.
- A record, such as `{ haiku: "<provider>/<modelId>" }`: each alias that it names uses that model, and each other alias
  uses the Turn's model. Each model is on the provider of the Agent's model.

## Give it a model and a key

Claude Code speaks the Anthropic Messages API. Thus the Agent's model, each model of `extraModels`, and a `model` Dial
of a Turn are on a provider whose API is Anthropic Messages. `jr2 check` and `jr2 up` read the API of each model from
the catalog of the Harness. Use one of these:

- The `anthropic` catalog provider, with `ANTHROPIC_API_KEY` in [`secrets`](../reference/config.md#secrets), as in the
  example.
- A gateway that serves the Anthropic Messages API, through [`harness.catalog`](../reference/config.md#harness-catalog).
  The catalog keeps the facts of the models, and only the endpoint changes.
  [Use a hosted provider or a gateway](use-a-hosted-provider.md) tells how.

A custom provider, [`harness.provider`](../reference/config.md#harness-provider), cannot run a guest harness.

The key is an API key. A Claude subscription (Pro, Max) cannot run a guest harness: Anthropic's terms let a product use
the Agent SDK with an API key only.

The key stays a [Held secret](../reference/glossary.md#held-secret) in `proxy`, in the
[Custodian](../reference/glossary.md#custodian). It never goes into the Sandbox. For each Turn, the Harness makes a
token of that Turn only, and gives it to `claude` as its API key. `claude` sends its model requests to
`https://model.jr2.internal`, which `proxy` serves. `proxy` admits only the models of the Turn, and refuses the token
when the Turn ends. The host needs no entry on the [Egress list](../reference/glossary.md#egress-list).

## What Claude Code reads

Claude Code reads all its settings sources, as its maker intends: the user's `~/.claude`, and the `CLAUDE.md`, the
skills, the subagents, the hooks and the settings of the Repo. A hook of the Repo runs in the Sandbox as Workspace code.
The Harness gives Claude Code no [project context](../reference/glossary.md#project-context), because Claude Code reads
its own. It adds the instructions and the [Briefing](../reference/glossary.md#briefing) to the end of Claude Code's
system prompt.

jr2 sets these settings at the flag tier of Claude Code, above the settings of the user and of the Repo. Thus a settings
file of the Repo cannot change them:

- the model host, the token, the model of the conversation, of each alias and of each subagent;
- the effort;
- the background tasks and the calls that are not model calls (telemetry, error reports, updates and the feedback
  survey), which are off;
- fast mode, which is off. jr2 has no Dial for it.

A setting `maxEffortLevel` of the user or of the Repo can make the effort lower. jr2 cannot make it higher again.

Claude Code gets only jr2's MCP servers: the Menu, as the tools `mcp__jr2__<event>`, and the Agent's
[MCP tools](../reference/glossary.md#mcp-tools), as `mcp__<server>__<tool>`. It does not load the `.mcp.json` of the
Repo. The definition names the Agent's MCP servers, as for each Agent (see
[Give an Agent MCP tools](give-an-agent-mcp-tools.md)).

## The tools that are off

Claude Code keeps its own tools, such as `Bash`, `Read`, `Edit`, `Write`, `WebFetch` and `Agent`. These run in the
Sandbox, beside the Agent's files. These tools are off:

| Tool                                                                            | Why it is off                                                                              |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `AskUserQuestion`, `EnterPlanMode`                                              | They wait for a person, and no person answers them in a Sandbox.                           |
| `ScheduleWakeup`, `CronCreate`, `CronDelete`, `CronList`, `Monitor`, `Workflow` | Their work goes on after the Turn ends, and nothing resumes the session then.              |
| `WebSearch`                                                                     | It runs on Anthropic's servers, where the Egress list does not apply.                      |
| `Edit`, `Write`, `NotebookEdit`, with `workspace: "read"`                       | A `"read"` Agent has no tool that writes a file. `Bash` stays, as for each `"read"` Agent. |

The background tasks are off too, for the same reason as `Monitor`: `Bash` and `Agent` have no `run_in_background`. A
subagent runs in the call of its `Agent` tool. The subagents of one model answer still run at the same time.

`WebFetch` stays. It fetches from the Sandbox, so the Egress list decides which hosts it reaches. No person answers a
permission prompt in a Sandbox, so the Harness allows each call that Claude Code would ask a person about.

## How a Turn ends

The Turn ends as each Turn ends: with a pick that moves the Machine out of the state, or when the state exits for a
different cause (see [Agents and Turns](../concepts/agents-and-turns.md#how-a-turn-ends)). The Harness reads each model
answer, and judges each call before it runs, in the order of the calls:

- Only the first pick of a model answer runs. A second pick of the same answer is refused.
- After a pick that ended the Turn, each later call of that answer is refused, with
  `This call did not run: a pick before it in your answer ended your turn.`
- Then Claude Code stops at the end of that model answer, and keeps each result in its session. A `claude` that does not
  stop within 5 seconds is interrupted.

A subagent can pick from the Menu too, and the same rules judge its picks. The
[Runaway](../reference/glossary.md#runaway) limits count the calls that Claude Code makes, as for each Turn.

At the next Turn of the conversation, the model reads the results of the last model answer. Then it reads the new
prompt, then the line `PostToolBatch hook stopped continuation: Your previous turn ended.` from Claude Code.

A [Steering message](../reference/glossary.md#steering-message), a notice and a change of the Allowed picks reach the
model after the calls of a model answer. Claude Code puts them in its next request as the context of a hook:
`PostToolBatch hook additional context: <text>`, or, after an answer with no call,
`Stop hook additional context: <text>`.

### The Dials and the conversation

The `thinkingLevel` [Dial](../reference/glossary.md#dials) is the effort of Claude Code. The effort of Claude Code has
no level that turns thinking off:

| `thinkingLevel`         | The effort |
| ----------------------- | ---------- |
| `off`, `minimal`, `low` | `low`      |
| `medium`                | `medium`   |
| `high`                  | `high`     |
| `xhigh`                 | `max`      |

A Turn with `continue: true` resumes the Claude Code session of the conversation. A Turn without it starts a new
session. Claude Code compacts its own context: jr2's [Compaction](../reference/glossary.md#compaction) does not apply.

Claude Code keeps the session file under the `HOME` of the image's user. An image with a `USER` keeps that `HOME` in the
files of the container, so a restart of the Sandbox's container loses the file. An image with no `USER` keeps
`/home/jr2` on a volume of the pod, so only a new pod of the Sandbox loses the file. At the end of each Turn, the
Harness copies the session file to the Custodian. When the file is lost, the Harness puts the copy back before the next
Turn. The Harness keeps no copy of a session file larger than 64 MiB. A loss of the file then loses that session, and
the next Turn starts a new one.

### When claude ends in a Turn

When `claude` ends in the middle of a Turn, for example at a memory kill, the Harness starts it again one time, in the
same Turn. The model reads this text, then its Allowed picks. When the session does not hold the Turn's prompt, the
model reads the prompt again in place of the Allowed picks:

`The machine restarted in the middle of your Turn, so the work of your last steps may be lost. Check what is done, then continue.`

When `claude` ends a second time in the same Turn, the Turn fails, and the run gets
[`agent.fault`](../reference/mechanism-events.md#agent-fault).

## A Turn's Usage

`proxy` counts the tokens of each model request of the Turn: the requests of the conversation, of each subagent, and of
Claude Code's own small requests. The count comes from `proxy`, not from Claude Code. The Harness prices the count of
each model from the catalog, and gives it with the end of each Submission, one entry for each model. jr2 adds it to the
[Usage](../reference/glossary.md#usage) of the run, by Agent and model, so the requests to the cheaper model have a line
of their own in `jr2 status` ([Read what a run cost](watch-a-run.md#read-what-a-run-cost)). When the withdraw of the
Turn's token cuts a model answer, `proxy` counts the output of that answer as its `max_tokens`, and so it does for each
other answer whose last usage it could not read. When the cut comes before the usage of the answer, `proxy` does not
know its input, and does not count it. When the Usage of a Turn does not come in time, or `proxy` or the Harness
restarted in the Turn, jr2 counts its Submission as not known, and the cost of the run is a lower bound. The
Settlement's `usageUnknown` says why. `proxy` writes the count of each answer to its log (`action=guest-usage`), and the
Harness writes the count of each Turn that a restart of the Harness cut (`action=left-turn`).

## Read the conversation

`jr2 logs` prints the conversation of a guest harness as it prints each conversation (see
[Read a conversation](read-a-conversation.md)). Each Turn starts with this line:

`[guest harness] claude-code <version>, model <id>, effort <effort>: the lines of this Turn come from a program in the Sandbox (ADR-0086)`

The lines of the Turn come from Claude Code, which runs beside Workspace code. Thus read them as you read the output of
a program in the Sandbox.

## Rules

`jr2 check` and `jr2 up` refuse a guest harness that cannot run. Each refusal starts with
`refusing: workflow "<workflow>": Agent "<slot>"`. For an Agent of a Machine that a different Machine invokes,
`(on the Machine composed as "<slot>")` comes after the slot:

- a value that is not of the field's shape:
  `has guestHarness <value> — guestHarness is "claude-code" or { name: "claude-code", extraModels? }, where extraModels is "cheaper", "none" or a record of haiku, sonnet, opus, fable to "<provider>/<modelId>" (ADR-0086)`.
  The same text follows `has guestHarness with the key "<key>"`, `has guestHarness named <name>`,
  `has guestHarness.extraModels <value>` and `has guestHarness.extraModels with the alias "<alias>"`.
- a model of a record that is not `<provider>/<modelId>`:
  `has guestHarness.extraModels.<alias> <value>, which is not "<provider>/<modelId>" (ADR-0086)`
- a Menu-only Agent. `<fix>` is
  `drop it where the Machine is registered: export const machine = customize(<import>, { agents: { <slot>: { guestHarness: undefined } } })`.
  For an Agent of a Machine that a different Machine invokes, each level adds one more `actors`. For an Agent of a
  Machine written inline on an `invoke.src`, which no `customize()` can name, `<fix>` is
  `drop guestHarness from the definition`:
  `has workspace: "none" and a guest harness — a "none" Agent's Turns run on the Instance Harness, which has no Sandbox, and a guest harness runs in the Agent's Sandbox: <fix>, or give the Agent a Workspace (ADR-0086, ADR-0031)`
- a model that is not on Anthropic Messages:
  `has a guest harness, and its model "<model>" is not a model of pi's catalog whose API is Anthropic Messages — a guest harness needs a model on a provider whose API is Anthropic Messages (anthropic-messages): give the Agent such a model, or no guest harness (ADR-0086)`.
  For a model of the custom provider, the text says
  `is on the custom provider "<id>" (harness.provider), whose API is openai-completions`.
- a model of `extraModels` on a different provider:
  `: guestHarness.extraModels.<alias> "<model>" is on the provider "<provider>", and the Agent's model "<model>" is on "<provider>": each model of a guest harness is on the provider of the Agent's model (ADR-0086)`
- a model of `extraModels` that is not on Anthropic Messages:
  `: guestHarness.extraModels.<alias> "<model>" is not a model of pi's catalog whose API is Anthropic Messages — a guest harness needs a model on a provider whose API is Anthropic Messages (anthropic-messages) (ADR-0086)`

`jr2 up` gives one line for each Agent with a guest harness, then a warning:

- `guest harness: workflow "<workflow>": Agent "<slot>" runs its Turns in claude-code, in its Sandbox, on <model> (ADR-0086)`
- `warning: guest harness: while a Turn of an Agent above is open, Workspace code in its Sandbox can act as that Agent: it can write on the guest harness's stream, and so deliver a pick of the Turn's Allowed picks, and it can spend the model key through the Turn's token. Give no guest harness to an Agent whose pick must be its own, a reviewer above all (ADR-0076)`

The provider preflight of `jr2 up` checks each model of a guest harness, and the model that `"cheaper"` gives.
[Fix a failed converge](fix-a-failed-converge.md) gives its errors.

The Harness refuses a Turn whose `model` Dial is not on Anthropic Messages. The run gets `agent.fault`, with this
reason:
`harness admission failed (400): agent "<slot>": the Turn's model "<model>" cannot run the Agent's guest harness (claude-code): the model "<model>" speaks <api>, and a guest harness needs a model on a provider whose API is Anthropic Messages (anthropic-messages) (ADR-0086)`

A Turn that cannot start `claude` fails. The run gets `agent.fault`, and its reason is
`submission settled failed: <text>`. `<text>` is one of these:

- the image has no `claude`:
  `the Sandbox Image has no claude program on its PATH, and an Agent with a guest harness needs 2.1.327 or newer, below 3.0.0 (ADR-0086)`
- its version is outside the range:
  `the Sandbox Image has claude <version>, and jr2 needs 2.1.327 or newer, below 3.0.0: install a claude in that range in the Sandbox Image (ADR-0086)`
- `claude --version` fails:
  `` `claude --version` in the Sandbox ended with <code>, and said "<output>"; jr2 needs 2.1.327 or newer, below 3.0.0 (ADR-0086) ``
- `claude --version` gives no version:
  `` `claude --version` in the Sandbox said "<output>", which is no version; jr2 needs 2.1.327 or newer, below 3.0.0 (ADR-0086) ``
- `claude` ended two times in one Turn:
  `claude in the Sandbox ended two times in the middle of one Turn (<end>, then <end>), so the Turn fails (ADR-0061)`.
  Each `<end>` is `exit code <code>`, `signal <signal>`, `signal <signal>, which the Harness sent`, `no exit status` or
  `it did not start`. The Harness does not know why `claude` ended: Workspace code in the Sandbox can end it too.
- the Harness could not read the stream of `claude` two times in one Turn, while `claude` ran:
  `the stream of claude from the Sandbox broke twice in one Turn (<error>), so the Turn fails (ADR-0086)`
- `claude` wrote a line of more than 16 MiB on its stdout. A JSON string of more than 4 MiB, such as a large tool
  result, counts as a short text:
  `claude in the Sandbox wrote a line of more than 16 MiB on its stdout, so the Turn fails (ADR-0086)`
- `claude` wrote a line of more than 128 MiB on its stdout, with all its strings counted:
  `claude in the Sandbox wrote a line of more than 128 MiB on its stdout, before the strings above 4 MiB are left out, so the Turn fails (ADR-0086)`
- the Harness told the guest agent to stop the output of `claude`, and more than 16 MiB still came:
  `the guest agent sent more than 16 MiB of the stdout of claude after the Harness told it to stop, so the Turn fails (ADR-0086)`

A Turn that keeps more than 8 MiB of model answers and tool calls, or more than 4096 tool calls and decisions, fails as
a Runaway, as a Turn that runs past the step budget does. Its reason is
`kept more than 8 MiB of model answers and tool calls in one Turn` or
`kept more than 4096 tool calls and decisions in one Turn`.

`proxy` answers a model request that it refuses with an error in the JSON form of the Anthropic API. `claude` and
Workspace code that sends a request with the Turn's token get the same refusals:

- `401`, for a token that is not live, such as the token of a Turn that ended:
  `jr2 custodian: the token is not live: the token of a guest harness lives for one Turn`. A request that is in progress
  when the Turn ends gets `jr2 custodian: the token was withdrawn: its Turn ended`.
- `403`, for a model that the Turn does not admit:
  `jr2 custodian: the model "<model>" is not a model of this Turn: this Turn admits <models>`
- `403`, for a path other than `/v1/messages` and `/v1/messages/count_tokens`:
  `jr2 custodian: model.jr2.internal serves POST /v1/messages and POST /v1/messages/count_tokens alone`
- `403`, for a server tool whose type starts with `web_search`, `web_fetch`, `mcp_toolset`, `code_execution` or
  `advisor`: `jr2 custodian: the server tool "<type>" is refused: <why>`. `<why>` says that the tool reaches the network
  past the Egress list, runs code on the model provider's servers, or runs a model that the Turn does not admit. For
  `mcp_servers`:
  `jr2 custodian: mcp_servers is refused: the model's servers would reach the network past the Egress list`
- `403`, for a content block whose source is a URL or a stored file, in `messages` or `system` (also in a tool result):
  `jr2 custodian: a content block with a source of type "url" is refused: the model's servers would fetch the URL past the Egress list`,
  and the same for `"file"`. An image or a PDF that `claude` reads from the disk goes as base64, and passes.
- `403`, for a `container_upload` block, and for the top-level `fallbacks`, `container` and a `speed` other than
  `"standard"`: `jr2 custodian: <what> is refused: <why>`.

These refusals are in `proxy`, so they apply to each request with the Turn's token. As a second layer, turn off **Allow
images and PDFs by URL**, web search, web fetch and the MCP connector for the organization of the model key, on the
Capabilities page of the Anthropic Console. Then the provider refuses such a request too.

## Read next

- [Agents and Turns](../concepts/agents-and-turns.md#a-guest-harness): what a guest harness changes in a Turn.
- [Add tools to the Sandbox](add-tools-to-the-sandbox.md): the Sandbox Image.
- [Use a hosted provider or a gateway](use-a-hosted-provider.md): a gateway for the `anthropic` provider.
- [Secrets and trust](../concepts/secrets-and-trust.md): who holds the model key.
- Reference: [`AgentDefinition`](../reference/authoring-surface/type-agentdefinition.md),
  [`GuestHarness`](../reference/authoring-surface/type-guestharness.md) and
  [`ExtraModels`](../reference/authoring-surface/type-extramodels.md)
- [ADR-0086](../reference/decisions/0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md):
  a guest harness runs in the Sandbox, and the Harness drives it over the guest agent's stream.
- [ADR-0076](../reference/decisions/0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md): a
  guest harness is the one exception to the rule that only the Harness acts as an Agent.
- [ADR-0059](../reference/decisions/0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md): the Custodian
  holds the keys, and serves the model host of a guest harness.
