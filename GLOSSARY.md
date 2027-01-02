# jr2

A kit of composable pieces that a user assembles into an xstate Machine for any agentic workflow, coding or otherwise.
Agents that use a Workspace work in isolated Sandboxes, and an Orchestrator that runs the Machine coordinates them.

## Language

### Instance and distribution

**Instance**:
A user-owned folder, made by `jr2 init`, that holds its Workflows and the deployment facts that a Machine cannot carry,
such as reach and credentials. This folder is the deployed Orchestrator, and it is a deployment assembly, not a unit to
share: reusable work is published as packages.
_Avoid_: workspace (collides with Workspace), project

**jr2 CLI**:
The `jr2` binary: the primary interface to an Instance, on top of the Orchestrator's API. It is installed globally and
also in each Instance; inside an Instance, a Forward makes the Instance's own copy the one that runs.
_Avoid_: cli tool, launcher (the global copy is the same package)

**Forward**:
The passing of a command, unchanged, from a global jr2 CLI to the Instance's own copy when the Instance holds a
different copy; the global copy then does nothing else. Outside an Instance, or when the Instance holds the same copy,
there is no Forward.
_Avoid_: handoff (a commit that a nested Workspace takes), shim, proxy, wrapper, delegate, relaunch, re-exec

**Kit version**:
The one version an Instance is: the version of the Orchestrator package that the Instance pins, which is the tag of
every Kit image it deploys, the Orchestrator's own included. The jr2 CLI that runs and the Assembly it publishes must
use that same version; two copies in one Instance are not a version but a refusal.
_Avoid_: CLI version, orchestrator version, kit release (when meaning the Instance's pin)

**Assembly**:
The Instance's Workflows, its config and what they import, as the one unit that the Orchestrator loads: what `jr2 up`
publishes to a running Orchestrator, and what a run holds for its life. The Orchestrator keeps the current Assembly,
every Assembly that a live run holds, and the one its `current` pointer names, and collects the rest.
_Avoid_: program (an executable), bundle (the staging mechanism), build, release, generation

**Instance manifest**:
A Kubernetes object that the user writes in the Instance folder, and that `jr2 up` applies to the Instance's namespace
and removes when its file is gone. It is the user's object and never one of jr2's own, and it is no part of the
Assembly.
_Avoid_: manifest (unqualified: an image, a package and the operator each have one), resource, add-on, overlay, chart (a
Chart is a Machine's)

**Assistant**:
The AI product that works for its user in an Instance folder, on the host and outside any cluster and any run: it
writes Machines, config and Sandbox Images from the docs that its Kit version bundles. It is never an Agent: an Agent
works inside a run, and an Assistant never does.
_Avoid_: agent (unqualified), coding agent (a `coder` Agent codes too), copilot, AI (unqualified)

**Console**:
The browser surface that the Orchestrator serves, where a person sees the Workflows, their runs and their Machines.
Observation needs no token; a Caller's credential unlocks the control that its scopes allow, so that a person can start
runs and see and answer the open Gates.
_Avoid_: visualizer (only one panel of it), dashboard, UI (unqualified), viz

**Kit image**:
An image that jr2 owns and builds, and that an Instance deploys but never authors. Kit images are the kit's second
channel of distribution, beside its packages, and they are released together with the packages, at one version.
_Avoid_: system image, base image, jr2 image (ambiguous with a Sandbox Image), instance image (retired: the
Orchestrator is a Kit image, and an Instance publishes an Assembly)

**Pinned image**:
An image that an Instance deploys but that jr2 neither owns nor builds. The kit names its exact bytes, so one Kit
version always deploys the same image.
_Avoid_: kit image (it is not jr2-owned), vendored image, third-party image, base image

### Machines and authoring

**Machine**:
The xstate state machine that defines the control flow of a workflow. It is the unit that a user writes.
_Avoid_: workflow, graph

**Workflow**:
A Machine or a Chart registered under a name in an Instance: the unit that the Orchestrator runs and that `jr2 run`
names, from one of three origins, a Machine in the Assembly, a Chart file in the Assembly, or a Chart published at run time; a named Chart is a child of its Chart wrapper, named `<wrapper>/<name>`. A Workflow is only that name, because the Machine carries all its parts, so the kit ships Machines and never
Workflows.
_Avoid_: app, pipeline

**Authoring surface**:
The names that an author writes in a Workflow's module or in an Instance's config, and nothing else. What the kit's own
packages share with each other is internal, and the Machines that the kit ships are not part of it.
_Avoid_: public API (the CLI and the HTTP API are public too), SDK, authoring API

**Orchestrator**:
The runtime that runs Machines, as the single writer of their run snapshots. Single means one writer, not one Workflow
per process: one Orchestrator hosts many Workflows and many runs.
_Avoid_: runner, engine (the loop that runs a model)

**Run status**:
How a run of a Workflow stands, as the Orchestrator records it: `live` while it runs, then one of six ends. `done`: the
Machine got to a final state; `failed`: a Failure that no state caught ended it; `error`: the run faulted on an error or
a mechanism event that no state of the Machine handled; `cancelled`: a person ended it; `lost`: what it held in the
cluster went away under it while no Orchestrator hosted it; `drifted`: jr2 keeps it but never resumes it, because of
drift.
_Avoid_: outcome (an Effect's output), result, state (the Machine's), settlement (a Submission's), stopped (xstate's)

**Run title**:
One line that tells a person this run from the other runs of its Workflow. Who starts the run can give it; else the
model that the config names in `titles` writes it from the run's input. It changes nothing that the run does, and it is
not an identity: two runs can have the same one.
_Avoid_: run name, label, description (a Machine's or a state's)

**Failure**:
The end that a Machine chooses for work that did not succeed, with a reason for a person. It goes up from the state that
fails, through each parent Machine, until a state catches it; when none does, the run ends `failed`. It is not a fault:
a fault is the end that nobody chose.
_Avoid_: abort and aborted (a Settlement's and the wire's), fault and error (a defect's), exception, throw, rejection

**Incident**:
Something that went wrong under a run and that a person can want to diagnose, whether or not it ended the run. Each
Incident has a kind from a fixed list, such as a memory kill, a lost Sandbox or a Runaway.
_Avoid_: fault (the end that nobody chose), crash, error (a Run status), failure (a Machine's choice)

**Actor**:
An xstate actor in a Machine that drives a remote worker through a Harness: a local handle in the Orchestrator for work
that occurs remotely. An Agent is an Actor in a named slot.
_Avoid_: agent actor

**Agent**:
A configured worker, such as a coder or a reviewer: a model, instructions, Working tools, MCP tools and access to the
Workspace. It is a data definition that a Machine carries in a named Actor slot, so its name is the slot's name and its
scope is that Machine; a Turn can set its Dials but never its identity.
_Avoid_: role, persona, roster entry

**Dials**:
The two fields of an Agent's definition that a Machine state can set for one Turn: the model and the thinking level,
which tell how hard to run and not who runs. All other fields are identity, which only the definition sets; what a Turn
is about and where it works is its Frame, not a Dial.
_Avoid_: options, overrides, settings

**Frame**:
What a Machine state sets for one Turn that is neither identity nor a Dial: the prompt, and the root directory of the
Working tools. It belongs to the Turn and not to the definition, because a Worktree exists only after its run starts,
so no definition can name it.
_Avoid_: overrides, input (unqualified), working directory (the mechanism, not the concept)

**Turn Placement**:
The mechanism half of a Turn, stated instead of resolved: where its Harness is and which Custodian delivers its picks.
It is not an authoring surface: in a real run, an Agent in a Sandbox gets it from its Workspace and an Agent with no
access to the Workspace goes to the Instance Harness, so only a test tier with no Workspace states it.
_Avoid_: coordinates, connection, transport

**Vocabulary**:
The workflow events that a Machine accepts, each with a name, a payload schema and an optional audience, scoped to that
Machine alone: a nested Machine keeps its own. It is the set that a Gate's accepted events and an Agent's Menu come
from, and the set that each delivery is validated against.
_Avoid_: events (unqualified), event manifest (the retired module export), schema

**writing**:
The transitions that one state writes for one event name; one name can have several writings, on one path or on
different paths. A writing belongs to the party that its state, or the nearest state above it, invokes, and at the root
it belongs to both parties.

**Machine shape**:
The facts about a Machine that decide whether it can still read a persisted snapshot: its states, invokes and
transition targets, but not what its guards and actions do. A mismatch between a snapshot and its Machine's shape is
**drift**, as is an Assembly the run holds that the Orchestrator can no longer read (lost from the volume, published
for another Kit version, or failing to load); jr2 keeps a run with drift but never resumes it.
_Avoid_: version (a content address, not an ordering), schema

**Gate**:
A pending external input on a run, from a human or any outside system (a webhook, CI), that lives while the state that
invokes it is active. It is an addressable resource with its own accepted events, because concurrent children park at
the same time and a caller acts on one specific decision.
_Avoid_: humanGate (humans are one caller among many), approval (one possible event, not the resource)

**Sender**:
The party that delivered an event: an Agent or a Gate. Only the Orchestrator writes the Sender, on each event that a
party delivers, and the Machine's own events have none.
_Avoid_: origin, Caller (the holder of the credential behind a Gate's answer)

**Caller**:
The holder of a credential that acts on an Instance from outside its Machines, such as a person, a CI job or a bridge
to a chat service: it starts a run, answers a Gate, sends a **Steering message** or cancels a run. A Caller can act
**on behalf of** another party, but that is the Caller's claim, which jr2 does not check, except where a **Hook**'s
signature covers it.
_Avoid_: principal (it brings policies and roles that an Instance does not have), user (a CI job is a Caller), actor
(xstate's word), Sender (a party inside the run)

**Steering message**:
Free text that a Caller, or the Machine, sends to one Agent of a run, named by its slot, which the Agent hears once,
without an interrupt. A Caller's is an instruction from outside the run; the Machine's can carry what another Agent said, which is
a peer's word, not an instruction. It is not a fact from jr2, and it is not a pick.
_Avoid_: steer (as a noun), notice (a fact that jr2 knows and the Agent cannot find), prompt (the Turn's, from the
Machine), interrupt (`abort` is the terminal act)

**Hook**:
An Instance's door, at a stable address, for one outside service that sends it deliveries, such as a forge or an alert
service. A Hook checks that a delivery is the service's and decides nothing: it is a Caller that can only answer a Gate
or bring items to a Source. Its Hook kind, such as `github` or `slack`, is the service's protocol.
_Avoid_: webhook (the service's request, not the door), endpoint, trigger, listener, subscription, intake; not an engine
hook or a git hook

**Hook kind**:
One outside service's protocol, as code that an Instance imports: what the service signed, how to read a delivery and
its payloads, the service's handshake, and the envelope of an answer that a person reads. It never holds a secret, and
one kind serves every Hook of that service.
_Avoid_: plugin, adapter (a Source's word), integration, driver

**Emit**:
A message of progress or notice that a Machine's author sends from it to whoever watches the run, beside its
automatic status. It is never control: nothing consumes an Emit, and an Emit cannot drive a Machine.
_Avoid_: event (what a Gate or an Agent delivers), log (not a diagnostic)

**Effect**:
Work that a Machine does outside itself: it runs a command, a Script or a Query, calls a URL, calls an MCP server,
pushes a branch or starts a run. A run that an Effect started is **dispatched by** the run that started it, and the two are independent:
an in-run child is a nested Machine, never a dispatched run.
_Avoid_: action (xstate's word), side effect, job, task, step, operation, errand, tool; sub-run, child run, nested run,
spawned run (a dispatched run is a run of its own)

**Script**:
An Effect whose work is a function of the Workflow, written beside the Machine, that starts programs in the Sandbox,
reads what they give, decides and returns one value. It holds no secret and makes no call with a right. Its function is
not Workspace code, and each program that it starts is. A **pinned** Script runs its programs on a clean clone of one
commit, apart from the live Sandbox.
_Avoid_: run, run script, step, job, task, shell script (it starts programs, and it is not a shell), Chart (a Machine as
data)

**Query**:
An Effect whose work is a function of the Workflow that makes calls which read, combines their answers and returns one
value. It starts no program and needs no Workspace. It names its calls, and each one changes nothing outside; a write is
a state of the Machine, also when it is safe to repeat. A Gate's look and a Source can read with one.
_Avoid_: probe, check, fetch, read (a Script reads files, and a look has a read), request, GraphQL query (one kind of
call that a Query can make)

**Open**:
A part that a Machine declares but does not bind, so that its composer binds it: for example, a Repo Slot with no url,
an Agent with no model, or an Effect with no url, program, MCP server or tool, or secret. It is the shape that a
packaged Machine ships in, `jr2 up` refuses an Open part that nobody bound, and a run never sees one, except an Open
body, which a run binds, and a Gate's Open look, about which `jr2 up` only warns.
_Avoid_: unset, default (an Open part has none), placeholder

**Open body**:
A body slot that a Machine declares and leaves for a run to bind with a Chart, stating the parts it lends, the Agents a
Chart may define, and the ceilings it sets. It is the one Open part that a run binds, and nothing a Chart names resolves
anywhere else.
_Avoid_: wrapper (any Machine with a body slot; the Chart wrapper is the one that declares an Open body), host,
template, sandbox

**Chart wrapper**:
A Machine that declares an Open body: the Workflow a Chart runs under, which lends the Chart its parts, allows its
Agents and sets its ceilings. A Chart never runs on its own.
_Avoid_: wrapper (unqualified: any Machine with a body slot, `workspace()` and `pool()` included), host, jig, chassis,
template, scaffold, fixture

**Chart**:
A Machine written as data alone, with no code of its own, that a run supplies to bind an Open body. Its text is a TOML
document. Its author is an Agent whose pick carries it; a Chart kept under a name is the same text, kept. Its states, transitions, events and
Agents are its own; every other part is one that the Open body lends it, named by its slot. It carries no url and names
no Turn's placement: the Open body places the Turns its Chart starts.
_Avoid_: dynamic workflow (a Chart under a name IS a Workflow), plan, script (a Script is an Effect), template, body (the
slot, not what fills it)

**Reference**:
A path lookup a Chart writes in place of data, `{{context.ticket.title}}` or `{ "$ref" = "event.summary" }`, that jr2
resolves on the run's context, event or input at invoke time. A path walk and nothing else: no operator, no call.
_Avoid_: template, expression, interpolation, variable, placeholder (the `{{ }}` spelling of a reference, not the thing)

### Turns and conversations

**Conversation**:
One Agent's exchange with its model, from its first Turn to its end: the prompts, the model's words, its tool calls and
their results. An Instance ID names it, and one conversation spans one or more Turns.
_Avoid_: session, transcript, chat, log

**Turn**:
One Agent's answer to the Frame that a Machine state set for it: the prompt, the work, and the pick that ends it. It
belongs to the state that asked for it and ends when that state stops waiting; it rides on a Submission but is not one.
_Avoid_: session (a conversation spans Turns), generation, request

**Instance ID**:
The identifier of one Agent's conversation, which jr2 computes and no author names. A Turn gets a fresh one unless it
continues, and one Agent has one continued conversation per Machine instance, which every state of that Machine may
continue until jr2 faults that conversation.
_Avoid_: conversation id, session id, conversation pin, scope

**Turn ID**:
The identifier of one Turn, which jr2 mints through its input mapper when a Machine state invokes the Agent and no
author names. Two Turns that
continue one conversation share an Instance ID and never a Turn ID, so a restore can tell which Turn an admission
belongs to.
_Avoid_: invocation id, run id (a run is a Machine instance), submission id (a Turn can ride several Submissions)

**Submission**:
One admitted prompt on a conversation: the Harness's unit of work. A Turn rides on a Submission, and a conversation,
which an Instance ID names, spans many Submissions.
_Avoid_: request, job

**Admission**:
The Harness's acceptance of a Submission, which the Orchestrator keeps as the coordinate it re-attaches by after a
restart.
_Avoid_: handle, ticket

**Settlement**:
How a Submission ends. It is one of four: completed, ended, failed or aborted. Completed: its run returned, and its
Turn is still open. Failed: the Harness could not run it to its end, as on a provider error, a Runaway or a restart
of the Harness. Ended: the Turn's own pick ended the Turn, from this Submission or from an earlier one of the same
Turn. Aborted: something else ended the Turn, or it was over before it started. The Orchestrator judges how a Turn
ended, and the Turn's sweep says it. It is what the history view reports for each Submission.
_Avoid_: result, status

**Usage**:
What the model calls of a Submission cost: the tokens that the provider reported, or that `proxy` counted for a guest
harness, and their cost in US dollars at the model's rates. A model with no rates has a cost of 0. The Usage of a run is
the sum of the Usage of its Submissions, by Agent and model; it is not complete while the Usage of one of them is not
known.
_Avoid_: spend (a secret is spent), cost (one part of Usage), billing

**Sweep**:
The Turn's sweep: the Orchestrator's end of an Agent's Submissions when the state that asked for the Turn stops
waiting. It settles the running Submission and every one queued behind it. It says how the Turn ended: by the Turn's
own pick, or by something else. Other sweeps are not this one: the image sweep of `jr2 up` (ADR-0039,
"swept N image(s)"), the Repo sweep of `jr2 gc` (ADR-0051), and the run sweep of the Orchestrator, which deletes the
ended runs older than `runs.retain` and, when the state volume is more than 80% full, the oldest kept conversations (ADR-0065).
_Avoid_: abort (the wire's route, not the act), cancel (the end of a run)

**Runaway**:
A Turn that will not end on its own, which the Harness ends when the Turn runs past the point where jr2 stops believing
it will end. It is a fault class, named for what jr2 observed and not for what the model did.
_Avoid_: degeneration (the model behavior, not the fault class), loop, hang, stall

**step**:
One tool call of a model answer that the engine takes up while a Turn is live, whether or not it runs: a call of a
Working tool, of an MCP tool or a pick, a call of an unknown tool or with invalid arguments, a pick that the Harness blocks as the
second pick of its model answer, each call of a model answer that hit the output limit, and the call that trips the
Runaway watch. A call that the engine takes up after the Turn is over is not a step. The Harness counts steps to find a Runaway. A
**step boundary** is the point after a model answer and the results of all its calls, and before the next model
request; there the Harness can restate the Turn part.
_Avoid_: turn (a Turn is the Agent's whole answer to its Frame), round, iteration, request

**Compaction**:
The cut that the Harness makes in a conversation's model context during a Turn: a summary plus a retained tail replaces
the earlier context, and the Harness states the Turn part again after them. The Harness decides when it occurs, by pi's
rule, and it changes what the model sees, never what jr2 recorded.
_Avoid_: summarization (one part of a Compaction), truncation (the failure that Compaction prevents), pruning

**Menu**:
The workflow events that an Agent can ever be offered in its Machine, which do not change for the life of a
conversation. It is what the Agent may say, as its Working tools are what it may do; the part that one Turn may pick now
is its Allowed picks.
_Avoid_: tools (unqualified), tool list

**Allowed picks**:
The part of the Menu that one Turn may pick now: the picks that the live Machine would accept from this Agent at this
moment. They follow the active mode and the guards, and they are empty while the invoking state is not at Rest.
_Avoid_: menu (the fixed set), open picks, active tools, legal moves

**mode**:
A child state of an Agent's state that invokes nothing. The Agent is at Rest there, with a different set of Allowed
picks.
_Avoid_: substate, phase

**Rest**:
The condition of an Agent's state in which a pick is answered: no state below it runs something, and no pending timer
will move the Machine to another state inside it. jr2 reads it from the Machine, and it is not a state.
_Avoid_: idle, the rest state (a state named rest means nothing to jr2)

**outstanding**:
A pick that is delivered and not yet answered.
_Avoid_: held pick (collides with Held secret), pending

**Chain**:
Every reply since a pick, oldest first, each one a **link**: a child's output, or an event of the Machine's that a party
below the Agent's state delivered, such as a Gate's answer or a nested Agent's pick. An event that the Machine sends
itself and a child's error are not links, and the last link is the pick's default answer.
_Avoid_: history (the view of Settlements), log

**Briefing**:
jr2's own text to the model: the facts about the Agent's seat and the mechanism that a correct Agent needs and cannot
find out for itself, and nothing about the task. It has a standing part, the same on every Turn, and a Turn part after
the Frame's prompt that carries the Allowed picks, any **notices**, and a **pick's briefing** for an Allowed pick whose
parameter needs one (a Chart).
_Avoid_: system prompt (the Turn part is not in it), preamble, header, instructions (identity's word), nudge (a
re-prompt of an open Turn)

**Project context**:
The repo's own text to an Agent in `/work`: the context files (`AGENTS.md`, `CLAUDE.md`) from its working directory up
to its Worktree's root (in `/work` or a slot's folder, that folder alone), or up to `/work` when the Workspace's
`projectContext` is `"workspace"`; the skills in `.pi/skills`, as pi finds them; of these, only the files that git does
not ignore, and a tracked file as the index has it; and the Sandbox Image's user context
(`~/.pi/agent`), when the image has one, which the Harness reads from the Sandbox as Workspace code left it. It is in
the system prompt after the `instructions` and before the Briefing's standing part. It is loaded once for each folder of
a conversation. A Menu-only Agent has none.
_Avoid_: Briefing (jr2's own text), instructions (identity's word), memory

**Working tools**:
The file and shell tools of an Agent, which its Harness runs in the Agent's Sandbox through the guest agent: what an
Agent may do, as its Menu is what it may say. No program that they run can reach what the Harness holds, because the
Harness is not in the Sandbox. The Agent's access to the Workspace decides which of them it gets, and a Menu-only Agent
gets none.
_Avoid_: tools (unqualified), sandbox tools

**MCP tools**:
The tools of the MCP servers that an Agent's definition names: what an Agent may do through a service, beside its
Working tools and its Menu. The Instance's config declares each server by a name of the author's, and the Agent names
the servers and, for a remote server, the tools that it may call. They are fixed for a conversation, and a call to one
is never a pick. A call that needs a person's approval is not made with an MCP tool: the Machine makes it as an Effect,
after a Gate.
_Avoid_: connector, plugin, integration, extension, tools (unqualified)

### Sandboxes, Harnesses and secrets

**Sandbox**:
The isolated pod in which an Agent works, with a filesystem of its own, a network whose only exit is its Custodian, and
a kernel of its own unless the admin of its cluster accepted a lower Level. Agents in different Sandboxes share no host
resources: no ports, no filesystem, no process space. It is jr2's security boundary: the Agents in one Sandbox share its
files and have free rein in it, jr2 trusts nothing that a Sandbox puts out, and jr2 keeps no Harness and no secret of
its own in it. While a Turn of a guest harness is open, the Sandbox also holds that Turn's token, which is no key: like a
Stand-in, it means something only to `proxy`, which takes it only for that Turn's models. From the inside, a Sandbox
behaves like an ordinary Linux host; enforcement stays outside it so an Agent works on its task rather than debugging or
probing its environment.
_Avoid_: worker pod, container, VM, microVM

**guest agent**:
jr2's one program in a Sandbox, `jr2-guest`, and the first process there: it runs the programs and the file operations that
the Sandbox's Custodian asks for, and it serves no other caller. It holds no secret and decides nothing, so Workspace
code that takes its place gets nothing outside the Sandbox.
_Avoid_: agent (unqualified: an Agent is a role of a model), Harness (which is never in a Sandbox), spawner, runner, execd,
shim

**guest protocol**:
What a guest agent and its Custodian say to each other: the calls that the Harness and the Effector open on the
connection that the guest agent made, and its answers. What comes from the guest agent is the Sandbox's word, and never
jr2's.
_Avoid_: guest wire, spawner protocol, RPC

**guest harness**:
A program of another maker that has an engine of its own, such as Claude Code or Codex, and that the Harness starts in
the Sandbox and drives for one conversation. It is in the Sandbox with Workspace code, so jr2 trusts what it puts out as
it trusts the Sandbox: not at all. An Agent names its guest harness in its definition.
_Avoid_: Harness (unqualified: that is jr2's own, in a Custodian), engine (the loop that it holds), agent, CLI, runner

**Harness**:
jr2's own long-running server that hosts the conversations of Agents, runs their Working tools in their Sandbox and
calls their MCP tools. It is a container of a Custodian and is never in a Sandbox: each Sandbox has one in its
Custodian, and the Instance has one as the Instance Harness. A program in a Sandbox that has an engine of its own is a
guest harness, never a Harness. It holds no Agent of its own: each Submission carries the
definition that it runs.
_Avoid_: flue agent, server, `local()`

**engine**:
The loop that runs a model's requests and the tool calls of each model answer, for one conversation: in the Harness, or
in a guest harness. The Harness can replace it: the engine is not the Harness's
contract. What the engine keeps of a conversation is its **engine part**, in a folder that the engine names, which jr2's
record does not read.
_Avoid_: runtime, runner, agent loop, harness (the server that holds the engine; a program such as Claude Code or
Codex is a guest harness), Orchestrator

**Instance Harness**:
The Harness of the Instance Custodian, which serves no Sandbox: the Turns of every Menu-only Agent run on it, also when
a Workspace encloses that Agent. It has no Worktree, and it keeps a conversation only while a live run holds it.
_Avoid_: shared harness, global harness, dev harness

**control credential**:
The key of a Harness, which the Harness proves to the Orchestrator on each connection that it opens for an Agent. With
it the Harness acts for the Agents that run on it and for no other: it reads an Agent's Menu, delivers its pick and
sends its conversation. No Sandbox holds it. It is not a Caller's credential: it starts no run, reads no run state and
answers no Gate.
_Avoid_: control token, Sandbox token, agent token, Harness principal, control principal

**Custodian**:
The pod of jr2's own programs that is outside a Sandbox and serves that one Sandbox, or serves none as the Instance
Custodian. It holds each secret that the Sandbox's work uses, and it decides all traffic out of the Sandbox: it carries
what the Sandbox's Egress list permits and refuses all else, with a reason. Its programs are in three containers, so
that each holds only what it needs: the Harness, which holds no secret; the Effector, which holds the Effect secrets;
and `proxy`, which holds the Held secrets and receives the Sandbox's traffic. No Workspace code runs in it, and no
traffic of its Sandbox goes around it. A Sandbox and its Custodian are one unit: when one of them is gone, the Workspace
has no Continuity.
_Avoid_: proxy (one container of it, and the Forward's word), sidecar (it is a pod of its own), Brain, companion, MITM,
vault, egress gateway, gateway, firewall

**Instance Custodian**:
The Custodian that serves no Sandbox: at most one per Instance, and present only when the Instance needs it. It holds
the Instance Harness and the Instance Effector.
_Avoid_: shared Custodian, global Custodian

**Fence**:
The network of a Sandbox or a Command pod, which is its only one: the pod can send to its Custodian and to nothing else,
each permitted name that it asks for resolves to that Custodian, each other name does not exist for it, and all else
that it sends is dropped, whatever rights a process has in the pod. Through it the pod cannot reach another Sandbox,
another Custodian, a node or the cluster.
_Avoid_: network policy (its mechanism), firewall, sandbox network, isolation (unqualified)

**Egress list**:
The names that a Sandbox may reach, each with its ports: the Instance states a default, and a Workspace that states its
own list replaces it. A name decides, and an address is never an entry. On one port, each host that speaks TLS or HTTP
can have an entry, and at most one host that speaks neither. It governs Workspace code only: a host that a Held secret
is bound to needs no entry, and what the Custodian itself calls for jr2 needs none.
_Avoid_: allowlist, allowed hosts (**Allowed picks** is a Menu's), whitelist, reach, egress policy

**Intercepted host**:
A host whose TLS the Custodian ends, so that it reads each request, can put a Held secret in place of a Stand-in, and
refuses a request for another host: each host that the Custodian holds a secret for, and each host that the Egress list
marks.
_Avoid_: MITM host, inspected host, terminated host

**Tunneled host**:
A host on the Egress list that is not an Intercepted host: the Custodian checks the name and carries the bytes, and the
client sees the host's own certificate or host key. The Custodian does not see what is sent.
_Avoid_: pass-through host, allowed host, trusted host

**Held secret**:
A credential that the Custodian holds and that is spent only through it: a model API key above all, the token of an MCP
server that an Agent names, and each secret that a Workspace grants to its Sandbox. It is never in a Sandbox and never
in the Harness, which holds only its Stand-in, so no Agent can take it. Workspace code can spend it through the
Custodian, while the Sandbox lives, only when its Workspace grants that secret, or, for a model's key, while a Turn of a
guest harness is open.
_Avoid_: masked secret, injected secret, proxied key, secret (unqualified)

**Stand-in**:
The value that is held in place of a Held secret where the secret must not be: in the Harness, and in a Sandbox for a
secret that its Workspace grants. It is no secret itself: it means something only to the Custodian, only from a caller
that may spend that secret, and only toward a host or a route that the secret is bound to; sent to a Tunneled host, it
arrives as it left. From a Sandbox, the Custodian takes a Stand-in only for a secret that its Workspace grants.
_Avoid_: placeholder (an Open part's word), dummy key, fake key, token, mask

**Workspace code**:
Each process whose program or input comes from the Workspace's shared files: what an Agent's Working tools run, tests
and builds, git and what a repository's own config makes it run, a stdio MCP server, a command that a Machine runs and a program that a Script starts, in the Sandbox or in a Command
pod, and each container that a Docker daemon of the Sandbox starts for them. Any Agent can
run what another Agent wrote, so jr2 trusts none of it, and no credential that acts for an Agent is where Workspace code
runs. The one exception is a guest harness: while its Turn is open, Workspace code can do what the guest harness can. The
function of a Script reads what these processes give and is not one of them: it runs in a script pod.
_Avoid_: agent code (any Agent can run another's), user code, untrusted code (unqualified), tool process

**Check pod**:
The one-shot pod in which the provider preflight of `jr2 up` checks the models that the Harnesses run, and the tool list
of each remote MCP server that an Agent names, before the converge writes an object that the Orchestrator or a Custodian
reads. It is made as a Custodian is made and calls out as one does, and it has its own copies of the objects that it
reads and labels that no Custodian has. Its check container calls each model as a Turn calls it. The preflight is the
step of `jr2 up`, and a check is what the check container does for one model: one call, and at most a second one after
an answer in text; for an MCP server, it reads its tool list once. `jr2 check` is not this check: it runs the typecheck
and the Machine walk of `jr2 up`, with no pod and no cluster.
_Avoid_: probe, probe pod, preflight pod, test pod, Harness (it runs none)

**Effector**:
The container of a Custodian where jr2's own process holds the Effect secrets, which the Orchestrator must not hold, and
makes the calls to the outside that jr2 makes for a Machine or a Hook: the Effector of a Sandbox's Custodian, or the
Instance Effector. No Workspace code runs in it. It serves a Machine's Effects and, as the Instance Effector, the Hook
door, and it knows no Hook kind or service. Every Effect runs in it except four: a command, which runs beside the Agent or in a Command pod; a Script, whose
function runs in a script pod; a Query, whose function runs in a query pod and whose calls run in the Instance
Effector; and a dispatch that names no target, which runs in the Orchestrator's own process.
_Avoid_: Courier, Actuator, Clerk, machine container, tool image, Sandbox Effector (no Effector is in a Sandbox)

**Instance Effector**:
The Effector of the Instance Custodian, for an Effect that calls a URL and reads no Worktree file, for an Effect that
calls an MCP server, for a dispatch that starts a run on another Orchestrator, and for the Hook door's two operations:
it checks an HMAC with a Hook's secret, which the Orchestrator never holds, and makes the door's one call out.
_Avoid_: sidecar, worker, runner

**Command pod**:
The one-shot pod in which a command runs apart from the Sandbox: one that names an Effect secret, one that pins a
commit, or one that names files. It also runs the programs of a pinned Script. It holds what the command states, and never the live Worktree: a clone of the pinned commit or of the tip of a branch, the named files, or an empty folder; and the secrets that the command names. It is behind a Fence, it reaches out only through the Custodian of its Workspace's Sandbox, and it ends with the command or with the Script.
_Avoid_: Sandbox Effector, job, runner, worker, sidecar

**script pod**:
The pod in which the function of a Script runs. It is jr2's own, with no secret and no network, on a kernel of its own,
and it reaches the Sandbox only through the Orchestrator. One serves the Scripts of one Workspace of one run, and a
pinned Script gets one that no other function used.
_Avoid_: runner, worker, sidecar, Sandbox (no Agent and no Worktree is in it), binding

**query pod**:
The one-shot pod in which the function of one Query runs. It is jr2's own, with no secret and no network, on the node's
kernel with a seccomp filter of jr2's own, and it ends with the Query.
_Avoid_: runner, worker, sidecar, script pod (a kernel of its own, and it lives longer)

**Effect secret**:
A secret as an Effect uses it: an Effector holds its real value, and the Command pod of a command that names it holds it
while that command runs. It is a placement, not a kind: one secret is a Held secret where an Agent's work uses it and an
Effect secret where an Effect names it, and it can be both.
_Avoid_: secret (unqualified), injected secret

**Sandbox Image**:
The user-owned image that a Sandbox runs: the tools that the Agent's Working tools can reach, the program of each stdio
MCP server, and the shell that a human gets in the Sandbox. It supplies tools and holds no logic of a Workflow: that logic is in the
Instance, in the Machine, a Script or a Query. A Workspace names it as a fact of its Machine, built by `jr2 up` or
brought from a registry, and it carries no part of jr2.
_Avoid_: workspace image (a Workspace is a Machine; the image is the pod's), agent image, harness image (the kit's own),
toolchain

**Sandbox node**:
A node that an Instance's Sandboxes may be placed on: every node where an ordinary pod lands, unless the Instance
selects otherwise, for all its Sandboxes or for a Node class, and of those only the nodes that have the Proof of each Requirement and of each function that the Sandbox needs, and that `jr2 up` did not leave out for the Instance's Sizes. A Workspace with Docker access needs one more, so fewer nodes can serve it. A person
labels no node for it, and the set moves as nodes come and go.
_Avoid_: worker, candidate node, eligible node, data-plane node, schedulable node (the wider set that build platforms
are read from)

**Node class**:
The name that a Machine gives to the kind of Sandbox node that its Workspace needs, such as `highmem`, and that the
Instance maps to nodes. It is a fact of the Machine, never of a run, and a composer can change it. A Workspace that
names none uses the Instance's own selection. It says only where a Sandbox runs: it gives no device and no Size.
_Avoid_: class (unqualified), node pool, placement, Size (how much, not where); not Karpenter's NodeClass, which is a
template for the nodes that Karpenter starts

**Requirement**:
What a Sandbox, or another pod of jr2's that needs a boundary, needs of its cluster, such as the Fence or a kernel of
its own. jr2 states each
one and proves it with a Trial, and the cluster gives it by the means that its admin chose. The ones that an Instance
needs follow from what its Machines ask for: Docker access adds one, and so does a Query.
_Avoid_: property, guarantee, capability (a Linux capability), policy, mechanism (what a cluster uses to meet one)

**Trial**:
What jr2 does to try to break one Requirement, or one function that a Sandbox needs, on one node: short pods, or a question to the API server. A Trial judges what happens there, not how the node is configured. A node that fails one gets no Proof. The Trial of the function `work` can also prove a part, which is sufficient for some Workspaces.
_Avoid_: check (what a Check pod does), probe, test, scan, audit

**Proof**:
The record on a node that a Trial passed there. Its value says what the Trial proved: a Level of the Requirement, or, for
the function `work`, `full` or `group`. `group` serves only a Workspace with no Repo Slot. It is no Level: no admin
accepts it.
_Avoid_: label (its form), attestation, certificate, result

**Level**:
How much of a Requirement a cluster must prove. An Instance always asks for the full Level, and only the admin of a
cluster can accept a lower one, in a record of that cluster.
_Avoid_: Isolation case, mode, tier, isolation level, sandbox mode, waiver, policy

**Docker access**:
Whether a Workspace's Sandbox has a Docker daemon of its own, which runs as root in the Sandbox's kernel; the default is
none. Only a Sandbox on a kernel of its own can have it, on a node with the Proofs of `privilege` and of `docker`, and a
Workspace that asks for it elsewhere is refused, never given less. It gives Workspace code nothing of jr2's, because jr2 keeps no Harness and no secret of its own in a Sandbox. The
token of an open Turn of a guest harness is in reach of Workspace code without Docker too. It
is a fact of the Machine: a composer can change it.
_Avoid_: Docker mode, mode (a child state of an Agent's state), Docker-in-Docker, DinD, privileged mode, Docker socket,
rootless, rootful (there is one kind)

**Size**:
The ceiling of memory and CPU, and nothing else, that a Workspace states for its whole Sandbox and that jr2 reserves in
full. It is a fact of the Machine, never of a run: a composer can change it, and an Instance only sets the default for a
Workspace that states none. The Sandbox's Custodian, and the cost of a kernel that is not the node's, are on top of the
Size, not part of it.
_Avoid_: resources, requests, limits (the pod fields it becomes), class (a placement word), quota (the cluster owner's
cap)

**User Container**:
An optional container in a Sandbox pod: a user-owned image, named by the Workspace like the Sandbox Image, that runs its
own entrypoint and shares the pod's checkouts and ports. It is the zero-contract seat for unattended services and for
sessions whose credentials the Agent must not reach (not in a Sandbox with Docker access, where Workspace code can reach
each container's files: ADR-0085): jr2 puts nothing in its process and never commands or probes it. It gets only what
the checkouts need and the trust of the Sandbox's CA, as each container of the Sandbox does.
_Avoid_: sidecar (its deployment shape), debug container (a one-off attach, not a seat), dev container

### Work, Workspaces and Repos

**Source**:
The port from which a Pool gets its work items. A queue, a generator or a re-queried set can be a Source, and a Work
Source is one Source adapter. A Source can pull (read its set again) and be pushed (hear a Hook, which either tells it to
read again or carries an item to it); when it can read, the read is the truth.
_Avoid_: queue (one possible backing, and not FIFO), feed

**Pool**:
The Machine that the kit supplies to run one worker for each Source item, with a limit on how many run at the same
time. A worker is a child Machine inside the Pool's run, or a run of another Workflow that the Pool dispatches. A Pool
of runs can be **standing**: jr2 keeps it live for the Instance, and it parks when it has no work instead of ending.
_Avoid_: scheduler, work loop, intake, router

**Work Source**:
The Source adapter for tickets, modeled as a set of behaviors and not as one common data schema. It owns the dependency
graph of its items and gives out the Ready-set, so the Machine never encodes a dependency edge.
_Avoid_: ticket system, backend

**Ready-set**:
The work items that a Work Source can give out now: the items that nothing blocks, in dependency order. It changes
during a run, so it is not a fixed queue.
_Avoid_: queue, backlog (all the items; the Ready-set is the unblocked part)

**Schedule**:
The Source adapter for time. It gives one item, a tick, for each due time of a cron expression. A Pool gets only the
latest due tick, and only while that tick is not too late to start.
_Avoid_: cron (the syntax of its expression), timer, trigger

**Workspace**:
A long-lived Sandbox bound to one unit of work, modeled as a child Machine that wraps the author's body Machine. A coder
Agent and a reviewer Agent of that unit of work share one Workspace, so a Workspace is per unit of work and not per
Agent run.
_Avoid_: workspace pod

**Placing**:
The Workspace state in which its Sandbox waits, with no deadline, for capacity: a node, or room under the cluster
owner's quota.
_Avoid_: pending (a Pod phase, and the Gate's word), queued, parked (a Gate's), admission (the Harness's)

**Lease**:
The assertion that a Workspace is still wanted, renewed for the whole life of its Sandbox; a Sandbox whose Lease lapses
is deleted as abandoned. It only asserts: the run learns nothing about Continuity from the Lease.
_Avoid_: heartbeat (the timer it replaced), keepalive (an annotation, not the concept), shutdown time (the field that it
moves, not the concept)

**Continuity**:
Whether a Workspace is still the one that its body Machine attached to. It is not existence: a Sandbox can still exist
after its clones, Worktrees and unpushed commits are gone.
_Avoid_: liveness (what the Lease asserts), health (a probe concept, about serving)

**Repo**:
A git repository, identified by the host and path of its url, so urls that differ only in scheme, user or a `.git`
suffix are one Repo. A Machine names a Repo only through a Repo Slot: a Repo has no name, and a user declares no catalog
of Repos.
_Avoid_: project, source, remote, catalog entry, repo name

**Repo Slot**:
The Machine's own name for one Repo that its Workspace attaches. The Machine binds it, leaves it Open, or binds it from
each run's input; jr2 gives it no meaning.
_Avoid_: role, alias, repo name, workdir, primary repo

**Binding**:
What a Repo Slot resolves to: a Repo's url and an optional base. The Sandbox's own clone stays on that base, and a new
branch starts from it. With no base, both use the Repo's own default branch.
_Avoid_: config, catalog entry

**Project layout**:
The convention for the checkouts in a Sandbox: under each Repo Slot, the Sandbox's own clone of the Repo, with the
Worktrees beside it. An Agent reads the clone and works in a Worktree. The Instance's cache of the Repo is not part of the
layout.
_Avoid_: directory structure, repo tree

**Worktree**:
A git worktree of a Repo Slot, in a folder that a Machine names, beside the Sandbox's own clone. It holds one branch, or
one commit with no branch. The Machine, not jr2, chooses how many Worktrees it cuts, their branches, and which Agents
work in them.
_Avoid_: checkout, task branch

**Cut**:
An Effect's act that makes a Worktree, or reads the one that a cut already made at that path. In a nested Workspace, a
cut can make a branch at a Handoff. A cut that cannot happen changes nothing.
_Avoid_: attach (the Workspace's step, which only clones), provision

**Handoff**:
The commit of one Worktree, as a cut in an enclosing Workspace of the same run read it, which a nested Workspace takes
at its cut. The Machine passes it as data, and jr2 finds each of its facts in the run's ledger before the cut takes it:
only that commit and its ancestors enter the nested Sandbox's clone.
_Avoid_: handoff branch, remote, hand-off, Forward (the CLI's)
