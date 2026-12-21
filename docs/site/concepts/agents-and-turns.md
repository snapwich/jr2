---
title: Agents and Turns
description: What an Agent is, what one Turn of an Agent holds, how a Turn ends, and what jr2 does when a Turn fails.
---

An [Agent](../reference/glossary.md#agent) is a model with instructions, which a
[Machine](../reference/glossary.md#machine) invokes to do the work of a state. Its definition tells who it is: its
model, its instructions, and what it can do to the [Workspace](../reference/glossary.md#workspace). A
[Turn](../reference/glossary.md#turn) is one answer of the Agent to one state. It holds the prompt of the state, the
work of the Agent, and its pick from its [Menu](../reference/glossary.md#menu). This page tells what a definition holds,
what a state sets for one Turn, and how a Turn ends.

## Why the work is in Turns

A long [Conversation](../reference/glossary.md#conversation) in which a model decides all the work is difficult to
review and difficult to control. In jr2, each state of the Machine asks the Agent for one thing. The Agent does that
thing, then picks an event. The Machine decides where the run goes next. Thus the Agent does one thing at a time, and
the [Console](../reference/glossary.md#console) shows the state of each Turn.

A model cannot correctly control some parts of a Turn, so jr2 controls them. jr2 sets where the Agent works and how its
Turn ends. It also decides what to do when a Turn does not end. You do not write that code, so you cannot forget it.

## The definition

An Agent is an [`agent()`](../reference/authoring-surface/agent.md) under `actors` in
[`jr2Setup`](../reference/authoring-surface/jr2setup.md): `actors: { coder: agent({ … }) }`. The key is the name of the
Agent. A state invokes it with `src: "coder"`. The definition is plain data, and it has these fields:

| Field           | What it tells                                                                          |
| --------------- | -------------------------------------------------------------------------------------- |
| `model`         | The model, as `<provider>/<model id>`. It is required.                                 |
| `instructions`  | Who the Agent is and how it works. The model reads them on each Turn.                  |
| `workspace`     | What the Agent can do to the Workspace: `"write"` (the default), `"read"` or `"none"`. |
| `thinkingLevel` | How hard the model thinks, when the state sets no other level. The default is `"off"`. |
| `description`   | A short text for the people who read the Machine. The model does not read it.          |
| `steerable`     | `false` refuses a Steering message from a Caller. The default is `true`.               |
| `mcp`           | The MCP servers whose tools the Agent can call, each with its allowlist.               |
| `guestHarness`  | A program of another maker, such as Claude Code, that runs the Turns in the Sandbox.   |

[`AgentDefinition`](../reference/authoring-surface/type-agentdefinition.md) gives each field.

An Agent belongs to the Machine that holds it. Two Machines in one run can each hold an Agent named `coder`, and the two
are different Agents. A Machine that you get from a package can leave its model
[`open`](../reference/authoring-surface/open.md), for you to bind with
[`customize()`](../reference/authoring-surface/customize.md). [Composition](composition.md) tells how.

`instructions` and `workspace` are the identity of the Agent. Only the definition sets them. A state cannot change them
for one Turn, because then the name of the Agent would not tell what it is.

## The Working tools

The [Working tools](../reference/glossary.md#working-tools) are the file and shell tools of an Agent: read, write, edit,
bash, grep and find. The [Harness](../reference/glossary.md#harness) is outside the
[Sandbox](../reference/glossary.md#sandbox), and runs each of them in the Sandbox, through the
[guest agent](../reference/glossary.md#guest-agent). Each program that they start, and the file I/O of read, write and
edit, runs as the user of the `sandbox` container. It can do all that this user can do, and it cannot reach what the
Harness holds, because the Harness is in a different pod. [Secrets and trust](secrets-and-trust.md) tells why, and what
[Docker access](../reference/glossary.md#docker-access) changes. The `workspace` field selects the Working tools:

- `"write"` gives all the Working tools.
- `"read"` gives no write tool and no edit tool. The Agent keeps bash, so a command can still write a file. A review
  Turn whose `cwd` is the review [Worktree](../reference/glossary.md#worktree) cannot move the branch with a change.
  [Workspaces](workspaces.md) tells how.
- `"none"` gives no Working tools. The Agent reads its prompt and picks from its Menu. This is a Menu-only Agent.

The field also tells where the Turn runs. An Agent with `"write"` or `"read"` works in the Sandbox of a Workspace, so a
state invokes it in the body of a [`workspace()`](../reference/authoring-surface/workspace.md). A Menu-only Agent has no
Sandbox. Its Turn runs on the [Instance Harness](../reference/glossary.md#instance-harness), also when a `workspace()`
holds it. [Architecture](architecture.md) shows where each Harness runs.

An Agent with a [guest harness](../reference/glossary.md#guest-harness) does not get these Working tools. It uses the
tools of its guest harness, which run in the Sandbox too (see [A guest harness](#a-guest-harness)).

## The MCP tools

The [MCP tools](../reference/glossary.md#mcp-tools) of an Agent are the tools of the MCP servers that its definition
names. They let the Agent act on a service, such as a chat or a ticket tracker, with a credential that it never reads.
The `mcp` block of `jr2.config.ts` declares each server by a name of yours, and the `mcp` field of the definition names
the servers and the tools:

- A remote server needs an allowlist: a list of tool names, or `"*"`. The Harness gives the model only those tools. The
  token of the server is a [Held secret](../reference/glossary.md#held-secret), so the model and the code of the
  Workspace never read it. Thus the list is a guarantee, except where Workspace code can also spend the token. There,
  `jr2 up` takes only `"*"`.
- A stdio server is a program of the [Sandbox Image](../reference/glossary.md#sandbox-image). It runs as Workspace code,
  inside the confinement of the Sandbox, so it takes no list. A Menu-only Agent cannot name one.

[The network of a Sandbox](workspaces.md#the-network-of-a-sandbox) shows the path of each kind: the Harness starts a
stdio server through the guest agent, and it calls a remote server through `proxy`.

A call of an MCP tool is not a pick. It changes nothing in the Machine, and the Turn goes on after it. The model reads
the text of the result. The Harness reads the tools of each server at the first Turn of a conversation, and keeps the
same tools until the conversation ends. The tools block has the Working tools first, then the MCP tools, then the Menu.
A server that does not answer at the first Turn fails the Turn.

An MCP tool runs when the model calls it, with no approval. A call that needs the approval of a person is the work of
the Machine: the Agent picks, a [Gate](../reference/glossary.md#gate) waits for the approval, and an `mcp`
[Effect](../reference/glossary.md#effect) makes the call (see [Effects](effects.md#mcp)).
[Give an Agent MCP tools](../guides/give-an-agent-mcp-tools.md) gives the fields and the refusals.

## What a state sets for one Turn

The `input` of the invoke is the Turn. It has five keys, and no other:

- **The [Frame](../reference/glossary.md#frame): `prompt` and `cwd`.** The prompt tells what this Turn is about. `cwd`
  is the directory where the Working tools work. A definition cannot hold a `cwd`, because a Worktree exists only after
  a run cuts it. Under a Workspace with [Repo Slots](../reference/glossary.md#repo-slot), a Turn of an Agent with
  Working tools states its `cwd`. A Turn that wants `/work` states it too. There is no default, because a search in
  `/work` hits `default/`, and a relative write lands outside each Worktree.
- **The [Dials](../reference/glossary.md#dials): `model` and `thinkingLevel`.** They tell how hard the Agent works on
  this Turn, and they replace the values of the definition for this Turn only. The Agent stays the same Agent.
- **`continue`.** It tells if the Turn continues the conversation of the Agent. See
  [Continue a conversation](#continue-a-conversation).

The state writes the input as a function of its context. Thus each Turn can have its own prompt and its own directory.

## An example

In this [Workflow](../reference/glossary.md#workflow), a coder fixes the tests of a
[Repo](../reference/glossary.md#repo), and a Menu-only checker reads the coder's summary. When the checker asks for
changes, the coder continues its conversation and thinks harder on that Turn:

::: tabs key:provider

== Anthropic

<<< @/examples/concepts/agents-and-turns/anthropic/fix.ts

== Local

<<< @/examples/concepts/agents-and-turns/local/fix.ts

:::

::: graph @/examples/concepts/agents-and-turns/anthropic/fix.ts

:::

The two Agents use the model of the tab. The `coding` and `fixing` states invoke the same Agent with different prompts,
and only `fixing` sets a Dial. The checker's Turn has no `cwd`, because it has no Working tools.

## One Turn

::: diagram sequence One Turn, from the state that invokes the Agent to the answer to its pick

- **Orchestrator**: the state that invokes the Agent
- **Harness**: runs the Turn
- **Sandbox**: runs the Working tools
- **model provider**: the model of the Agent
- Orchestrator → Harness: the definition, the Frame and the Dials
- Harness → model provider: the instructions, the project context, the prompt and the Briefing
- zero or more times
  - model provider → Harness: a Working tool call
  - Harness → Sandbox: the call, to the guest agent
  - Sandbox → Harness: its output
  - Harness → model provider: its result
- model provider → Harness: a pick from the Menu
- Harness → Orchestrator: the pick, as an event
- Orchestrator → Harness: the answer to the pick
- Harness → model provider: the answer

:::

The [Briefing](../reference/glossary.md#briefing) is the text that jr2 itself adds. The loop can run zero times: a
Menu-only Agent has no Working tools and no Sandbox. The Harness sends each model request through `proxy`, in the same
[Custodian](../reference/glossary.md#custodian), which holds the key of the model provider. The answer to the pick tells
the model if its Turn is over. With a [guest harness](#a-guest-harness), the loop runs in the Sandbox. The guest harness
sends its model requests to `proxy` itself, and the Harness takes only the picks and the MCP calls from it.

## How a Turn ends

A Turn belongs to the state that invoked the Agent. When that state exits, the Turn is over, for any cause: a pick of
the Agent, a [Gate](../reference/glossary.md#gate), a timer, or a `CANCEL`. jr2 then stops the work of the Agent on that
Turn, and it does not prompt that Turn again.

Usually, a pick of the Agent moves the Machine out of the state, and that ends the Turn. A pick whose target stays in
the state does not end the Turn. Then the Agent can pick again, one pick at a time. [The Menu](the-menu.md) tells which
picks an Agent can make, and when.

An `agent()` actor never finishes, so an `onDone` on its invoke never runs. Give the Agent a pick, such as `finish`, and
route on it.

## Continue a conversation

Without `continue`, each Turn starts a new conversation. The model knows only the instructions, the
[project context](#the-project-context), the prompt and the Briefing. Thus the prompt must give all that the Agent needs
to know.

With `continue: true`, the Turn continues the one conversation of this Agent in this Machine instance. Each state of the
Machine that invokes the Agent with `continue: true` uses the same conversation. A Turn without `continue` does not join
it. Thus, in the example, `coding` sets `continue: true` too, so that `fixing` continues the conversation of `coding`.

A Turn can join only a conversation that an earlier Turn started with `continue: true`. Thus, in a retry loop, put
`continue: true` on each Turn, also on the first. If the first Turn has no `continue`, attempt 2 does not see attempt 1.
A first Turn with `continue: true` gets no second start on a Runaway (see [When a Turn fails](#when-a-turn-fails)). jr2
accepts this, so that attempt 2 sees attempt 1.

`continue` is the literal `true`, not a `boolean`, so `continue: context.attempts > 0` is a type error. A state that
always starts a clean conversation leaves `continue` off. Spread it into the input only when a state must start a clean
conversation on some Turns only: `...(context.clean ? {} : { continue: true as const })`. A clean Turn does not start
the continued conversation again: the next Turn with `continue: true` joins the earlier one.

The conversation has no name that you write. jr2 makes its id from the run, the Machine instance and the Agent. Thus two
Agents never share a conversation. Two workers of a [Pool](../reference/glossary.md#pool) never share one either,
because each worker is a Machine instance of its own.

When jr2 sends [`agent.fault`](../reference/mechanism-events.md#agent-fault) for a continued conversation, it does not
continue that conversation again. The next Turn with `continue: true` starts a new one. Its prompt must then give the
full task again, because jr2 cannot write that prompt for you. A Harness restart is the only exception: the restarted
Harness keeps the conversation, so the next Turn continues it.

### The record of a conversation

The Harness prints each conversation to its pod log. It also sends each entry to the
[Orchestrator](../reference/glossary.md#orchestrator) during the Turn: each prompt, the text and the thinking of the
model, each call and the answer of each pick. The Orchestrator keeps these entries for as long as it keeps the run, so
you can read the conversation after the Sandbox is gone. The record holds no result of a Working tool or of an MCP tool,
because such a result is the text that the Agent read, which can hold a secret. The record is for a person to read. The
model never reads it, and a Turn never continues from it. `jr2 logs` and the bottom drawer of the Console show it. See
[Read a conversation](../guides/read-a-conversation.md).

## The Briefing

The Briefing is the text that jr2 itself gives the model. It tells facts that a correct Agent needs and cannot find for
itself. It tells nothing about the task: the prompt tells the task. It has two parts:

- **The standing part** is last in the system prompt, after the instructions and the project context, and it is the same
  on each Turn. It tells how the Agent acts on the run: with a pick from its Menu. It also tells the CPUs and the
  [Size](../reference/glossary.md#size) of the Sandbox, or that a Menu-only Agent has no Working tools. To an Agent with
  MCP tools, it tells that a call of an MCP tool acts on a service outside the workflow, is not a pick, and does not end
  the Turn.
- **The Turn part** comes after the prompt. It tells the directory of the Turn, its
  [Allowed picks](../reference/glossary.md#allowed-picks), the notices, and the [Steering messages](#steering-messages).
  [The Menu](the-menu.md) tells what the Allowed picks are. When they change during the Turn, the Harness tells them to
  the model again. When an Allowed pick carries a [Chart](../reference/glossary.md#chart), the Turn part also tells how
  a Chart runs (see [Charts](charts.md)).

A notice tells a Turn what happened before it. For example:

- The conversation is new, and the earlier context is gone.
- The processes of the Sandbox stopped at its memory limit.
- In a Sandbox on a kernel of its own, the kernel stopped one or more processes, at that limit or because the Sandbox
  had no memory left.
- The container of the Sandbox restarted, and each of its processes ended.

A notice about a conversation goes to the next Turn of that conversation. A notice about the Workspace goes to each
conversation that was in the Workspace when the processes stopped:

- A Turn that is open hears it before its next model request.
- A continued conversation hears it at its next Turn.
- The next Turn of the Agent whose Turn the stop cut hears it, also when that Turn is fresh.

A conversation hears each notice one time. A conversation whose own bash call already told it about the stop does not
hear the notice. A conversation that starts after the stop does not hear it, except the next Turn of the Agent whose
Turn the stop cut.

You cannot turn the Briefing off. It contains only facts that make the Agent work better. An `instructions` that tells
the same fact again does no harm.

## The project context

The [project context](../reference/glossary.md#project-context) is the text of the repo that an Agent works in. An Agent
with Working tools whose directory is `/work` or a directory in it gets it:

- the context files in the directory of the Turn and in each directory above it, up to a limit, the outermost first. In
  each directory, jr2 reads the first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD`
  that is there;
- the skills in `.pi/skills/<name>/SKILL.md` of that directory: their names, their descriptions and where they are. The
  model reads a skill's file with `read` when its task agrees with the description;
- the context file and the skills in `~/.pi/agent` of the user of the Sandbox Image, when the image has that directory.
  They come first.

The `projectContext` option of [`workspace()`](../reference/authoring-surface/workspace.md) sets the limit:

- `"worktree"`, the default: the root of the Agent's Worktree, `/work/<slot>/<name>`. In `/work`, or in the directory of
  a Repo Slot, jr2 reads that directory only. Thus a file that another Agent writes in `/work` does not get into the
  prompt of an Agent in a Worktree. An Agent whose directory is `/work` or `/work/<slot>` reads the context file of that
  directory with each value.
- `"workspace"`: `/work`. A `/work/AGENTS.md` then gets into the prompt of each Agent of the Workspace. That file is in
  no Worktree, so no diff shows it. Any Agent of the Workspace can change it.

jr2 reads no context file above `/work`. The project context goes in the system prompt between the instructions and the
standing part of the Briefing. jr2 reads it once for each conversation and directory, at its first Turn there. A change
to `AGENTS.md` during a conversation thus gets to the next conversation. A Menu-only Agent gets no project context.

jr2 reads a context file or a skill as git shows it to a reviewer. It leaves out a file that git ignores, because no
diff and no `git status` shows it: another Agent could put text in the prompt that no reviewer sees. In that directory,
the next name in the list above is read in its place. It reads a tracked file as the index has it, because git can hide
a change in the work tree from `git status`. Thus your change of a tracked `AGENTS.md` gets to the next conversation
when you stage or commit it. A new file that git does not ignore is read, and `git status` shows it. When git cannot
tell, for example when the image has no `git`, jr2 leaves the file out. These rules stop an Agent that changes the
prompt of another Agent by accident or with little effort. They do not stop an Agent that sets out to do it: in one
Sandbox, each Agent can change all the files. For a review that sees only the commit, give the review its own
[Workspace](workspaces.md), which takes the commit as a [Handoff](../reference/glossary.md#handoff).

jr2 reads the files with the rights of the Agent's own processes. A link from `AGENTS.md` to a file that the Agent
cannot read gives no text. In `~/.pi/agent`, jr2 reads only the context file and `skills/`, and not a file such as
`auth.json`.

Each Agent of the Workspace runs as the user of the image, and that user can write in its home. jr2 reads the user
context in `~/.pi/agent` of that home, in the Sandbox, as the Workspace code left it. Thus an Agent can write text there
for the system prompt of each later Agent of the Sandbox. jr2 accepts this, because each Agent of a Sandbox can change
all its files. In that directory, jr2 reads no link. The prompt names each file there with its path in the Sandbox, so
the model reads a skill's file there too.

The Harness reads the project context in the Sandbox, through the guest agent. It reads at most 256 KiB in all, in 20
seconds at most. When jr2 cannot read the project context, or the read passes a limit, the Turn runs without it, and the
Harness's log tells why.

An Agent with a [guest harness](#a-guest-harness) gets no project context from jr2. The guest harness reads its own
files, by its own rules, as on your computer.

## Steering messages

A [Steering message](../reference/glossary.md#steering-message) is free text to one Agent of a run. The Agent hears it
one time, and nothing interrupts the Agent. A [Caller](../reference/glossary.md#caller) sends one with `jr2 steer`, and
the Machine sends one with the [`steer`](../reference/authoring-surface/steer.md) action. A message is not a pick and
not an event: no guard reads it, and no Gate takes it. The Agent decides what to do with it, and it acts on the run only
with its picks.

A message goes to an Agent slot: the path of the Machine and the name of the Agent, such as `root/coder`. The slot of an
Agent in a child Machine starts with the path of that Machine, such as `review/reviewer`. `jr2 steer <run id>` lists the
slots of a run.

- When a Turn of the slot is open, the Harness adds the message to the Turn before the next model request.
- When the Turn ends with a pick before its next model request, the message waits for the next Turn of the slot.
- When no Turn of the slot is open, the message waits for the next Turn of the slot in the same Machine instance.
- When that Machine instance ends first, the message is not delivered. The run records it as `not-delivered`.

The Harness puts the message in the Turn part, after the notices and before the Allowed picks. It tells the model who
wrote the message:

- A Caller's message is an instruction from outside the run, with the name of the Caller.
- A message that the Machine relays from another Agent is information from a peer. The workflow did not write it. A line
  after the text says that it is not an instruction, and that the Agent does what the workflow asked.
- A message that the Machine relays from a Gate is what the Gate received, not an order. The workflow did not write it.
- A message from the Machine that relays no one is the text of the workflow.

[Steer an Agent](../guides/steer-an-agent.md) tells how to send one.

## When a Turn fails

jr2 tries to recover a Turn before it tells the Machine. When it cannot recover the Turn, it sends one event,
`agent.fault`, to the Machine. The Machine decides what to do next: the state that invokes the Agent, or a state above
it, routes `agent.fault`. `jr2 check` refuses a Machine without that route. In a [Chart](charts.md) the route is
optional. jr2 recovers from these failures:

- **The Harness or the model provider fails.** The Harness tries the model provider again during the Turn. When the Turn
  still fails, jr2 sends `agent.fault`. When a Harness restarts while the state is busy, jr2 starts the Turn again on
  the same conversation, and it sends no fault. If the restarted Harness cannot read the conversation, the Turn starts a
  new one, and the Briefing tells the model.
- **The Agent stops with no pick.** When the model stops and its Turn can still make a pick, jr2 prompts it again. It
  does this two times at most. Then it sends `agent.fault`.
- **The Turn is a [Runaway](../reference/glossary.md#runaway).**

A Runaway is a Turn that does not end by itself. The Harness ends a Turn when it makes the same tool call four times in
sequence, with the same arguments. It also ends a Turn of more than 256 [steps](../reference/glossary.md#step) on one
prompt. A step is one tool call that the Harness takes up while the Turn is live: a call of a Working tool, of an MCP
tool, or a pick. A call that does not run is a step too, for example a call of a tool that does not exist, or a call
that the model wrote after a pick that ended the Turn. A call that the Harness takes up after the Turn is over is not a
step. Then jr2 starts the Turn again one time, with the same prompt, on a new conversation. When that Turn is also a
Runaway, jr2 sends `agent.fault`. jr2 does not start the Turn again when it continues a conversation, or when the Agent
already made a pick in it. Then it sends `agent.fault` immediately.

A Turn of a [guest harness](../reference/glossary.md#guest-harness) is also a Runaway when the Harness keeps more than 8
MiB of its model answers and tool calls, or more than 4096 of its tool calls and decisions.

You cannot change these limits. They are a part of jr2.

## Compaction

A long Turn can fill the context window of the model. Then the model cannot answer, and the Turn fails. To prevent this,
the Harness takes a [Compaction](../reference/glossary.md#compaction) during the Turn. Before it sends the conversation
to the model, it examines the size of the context. When the context is near its limit, the Harness replaces the earlier
part of the conversation with a summary. The recent part stays. Then the Harness gives the Agent its working directory
and its Allowed picks again, as the newest message. The Turn continues with the smaller context.

The summary comes from the model and the thinking level of the Turn. jr2 tells the model that writes the summary to keep
the task of the Turn, each Steering message, the answers to the picks, each notice, the files that changed, and the
state of the tests and the commits. A Compaction changes only what the model sees. The history of the conversation keeps
all that was said.

You do not set when a Compaction occurs. The Harness calculates it by pi's rule, from the context window and the output
limit of the model. A model of a catalog provider, such as `anthropic`, has a known context window. A custom provider
gets it from [`harness.provider.contextWindow`](../reference/config.md#harness-provider-contextwindow) or from the
`contextWindow` of the model in `models`. A model with no context window gets no Compaction.

A [guest harness](#a-guest-harness) compacts its own context. jr2's Compaction does not apply to it.

## A guest harness

A guest harness is a program of a different maker, with an engine of its own, that runs the Turns of an Agent. Claude
Code is the one guest harness that jr2 runs. The
[`guestHarness`](../reference/authoring-surface/type-agentdefinition.md) field of the definition names it. Some teams
want an Agent to work in the loop of a coding tool such as Claude Code. That loop has its own tools, subagents, skills
and hooks, as on a laptop. A guest harness gives them that loop, and the Machine still controls the run.

The guest harness runs in the Agent's Sandbox, from the Sandbox Image. The Harness starts it there, through the guest
agent, and drives it over the stream of that program. The guest harness makes its own model requests and runs its own
tools in the Sandbox. The Harness gives it the Menu and the MCP tools of the Agent, and judges each pick by the rules of
each Turn: only the first pick of a model answer runs, and no call runs after a pick that ended the Turn. A Turn of a
guest harness has the same Frame, the same Briefing, the same Steering messages and the same `agent.fault` as each Turn.
The `thinkingLevel` Dial sets the effort of the guest harness.

The guest harness holds no model key. For each Turn, the Harness gives it a token of that Turn only, and `proxy` in the
Custodian puts the key in place of it. `proxy` also counts the tokens of the Turn, by model, and that count is the
[Usage](../reference/glossary.md#usage) of the Turn in the record of the run.

A guest harness has a cost in trust. It runs beside [Workspace code](../reference/glossary.md#workspace-code), as the
same user. While its Turn is open, Workspace code can act as the Agent. It can deliver a pick of the Turn's Allowed
picks, and it can spend the model key with the Turn's token. Thus give no guest harness to an Agent whose pick must be
its own, such as a reviewer. `jr2 up` names each Agent with a guest harness, and gives this warning at each converge.

[Run an Agent in Claude Code](../guides/run-an-agent-in-claude-code.md) gives the Sandbox Image, the field, the model,
the tools that are off, and the refusals.

## Rules

- `model` is required in each definition. `jr2 up` refuses a model that is still `open`.
- The input of a Turn has only `prompt`, `cwd`, `model`, `thinkingLevel` and `continue`. jr2 refuses a Turn with a
  different key.
- A Turn cannot set `instructions` or `workspace`.
- `cwd` is an absolute path. The Harness refuses a Turn with a relative `cwd`.
- Under a Workspace with Repo Slots, each Turn of an Agent with Working tools sets `cwd`. jr2 refuses the Turn without
  it.
- An Agent with `"write"` or `"read"` runs in the body of a `workspace()`. jr2 refuses its Turn outside one.
- `jr2 up` sees only the models of the definitions. It cannot see a model that a Turn sets as a Dial. The Harness
  refuses a model that it cannot find when the Turn starts.
- A Turn ends when the state that invoked the Agent exits.
- After `agent.fault` for a conversation, jr2 does not continue it, except after a Harness restart.
- `jr2 up` refuses an MCP server that the `mcp` block does not declare, a remote server with no allowlist, and a stdio
  server on a Menu-only Agent.
- A Steering message is at most 16 KiB. `steerable: false` refuses a Caller's message, and the Machine can still send
  one.
- `jr2 up` refuses a guest harness on a Menu-only Agent, and a guest harness whose models are not on one provider, or
  not on a provider whose API is Anthropic Messages.

[Set an Agent's access and Dials](../guides/set-an-agents-access-and-dials.md) gives the exact text of each refusal.
[Run an Agent in Claude Code](../guides/run-an-agent-in-claude-code.md#rules) gives the refusals of a guest harness.

## Read next

- [Set an Agent's access and Dials](../guides/set-an-agents-access-and-dials.md)
- [Read a conversation](../guides/read-a-conversation.md)
- [Run an Agent in Claude Code](../guides/run-an-agent-in-claude-code.md)
- [Give an Agent MCP tools](../guides/give-an-agent-mcp-tools.md) and
  [Write a tool as an MCP server](../guides/write-a-tool-as-an-mcp-server.md)
- [The Menu](the-menu.md), [Workspaces](workspaces.md) and [Architecture](architecture.md)
- Reference: [`agent`](../reference/authoring-surface/agent.md),
  [`AgentDefinition`](../reference/authoring-surface/type-agentdefinition.md),
  [`ThinkingLevel`](../reference/authoring-surface/type-thinkinglevel.md),
  [`agent.fault`](../reference/mechanism-events.md#agent-fault) and
  [`harness.provider`](../reference/config.md#harness-provider)
- [ADR-0018](../reference/decisions/0018-instance-agents-are-definitions-jr2-assembles-the-harness.md): an Agent is a
  definition, and a Turn can set its Dials
- [ADR-0023](../reference/decisions/0023-the-harness-prints-the-conversation.md): the Harness prints the conversation,
  and the Orchestrator keeps it
- [ADR-0028](../reference/decisions/0028-what-an-agent-may-do-to-the-workspace-is-part-of-its-definition.md): what an
  Agent can do to the Workspace is a part of its definition
- [ADR-0057](../reference/decisions/0057-a-turn-is-its-frame-its-dials-and-whether-it-continues.md): a Turn is its
  Frame, its Dials, and `continue`
- [ADR-0024](../reference/decisions/0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md): a Turn ends with the
  state that asked for it
- [ADR-0016](../reference/decisions/0016-agent-turn-mechanics-are-internal.md): jr2 owns the mechanics of a Turn
- [ADR-0062](../reference/decisions/0062-jr2-briefs-the-agent-on-its-seat-never-on-its-task.md): the Briefing and the
  project context
- [ADR-0002](../reference/decisions/0002-duplex-streaming-actor.md): Steering messages
- [ADR-0079](../reference/decisions/0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md):
  the MCP tools of an Agent
- [ADR-0035](../reference/decisions/0035-a-runaway-turn-is-ended-rerolled-once-then-a-fault.md): a Runaway
- [ADR-0036](../reference/decisions/0036-a-turn-compacts-its-own-context-mid-flight.md): Compaction
- [ADR-0086](../reference/decisions/0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md):
  a guest harness runs in the Sandbox, and the Harness drives it
