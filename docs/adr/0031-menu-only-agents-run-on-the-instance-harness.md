# Menu-only Agents run on the Instance Harness

A workflow should be able to run an Agent whose whole job is a decision — read some inputs, pick the next event — with
no Workspace, no worktree, and no per-run pod: the statelyai/agent shape, at conversational latency, on any configured
model. jr2's Menu already _is_ that decision surface (the invoking state derives what the Agent may say —
[ADR-0015](0015-authoring-surface-absorbs-the-mechanism.md)/[ADR-0029](0029-a-menu-is-fixed-for-a-conversation-and-a-turn-is-told-its-allowed-picks.md)),
and the mechanism was already Sandbox-agnostic: `agentRun` needs only an endpoint URL, a registration may carry no
Sandbox (`tokens.ts`), and the stub Harness proved a Harness is "only a different URL". What was missing was the
hosting: the only real Harness anywhere was the one of a Sandbox, so a Turn without a `workspace()` had nowhere to run.
Adopting statelyai/agent instead was rejected outright — it would be a second, weaker agent mechanism (no
Submission/Admission ledger, no re-attach, no Settlement, a menu that is not guard-narrowed) beside the one jr2 already
built.

## Decision

- **One Instance Harness per instance, deployed by convention.** It is the Harness of the Instance Custodian
  ([ADR-0005](0005-sandbox-pod-composition.md)). `jr2 up` converges that pod — a StatefulSet of one, the Kit images of
  each Custodian, the same wires — whenever any Agent slot carried by a registered Machine (ADR-0049's walk) declares
  `workspace: "none"` ([ADR-0028](0028-what-an-agent-may-do-to-the-workspace-is-part-of-its-definition.md)), a
  registered Machine places an Effect on the Instance Effector, a Hook needs that Effector
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)), or the config names a model
  for the titles of runs (below), and deletes it otherwise. The scan is static and definition-level, deliberately not
  workflow-level (workflow internals are not statically recoverable — the same line ADR-0018 drew for model preflight);
  a declared-but-never-invoked `"none"` Agent over-deploys, erring toward "the convention works when you need it". No
  config key names, sizes, or addresses it, and none is a switch for it.
- **Placement is definition-wins, not nearest-wins.** A `workspace: "none"` Agent's Turn runs on the Instance Harness
  _always_ — even invoked from inside a `workspace()`. It is ADR-0028's thesis extended one step: an Agent that touches
  no Workspace has no reason to run in one, and a Sandbox — torn down at its Workspace's final state, replaced after an
  eviction — is the wrong home for a conversation whose definition says it needs no Workspace. A conversation is an
  Instance ID _on one Harness_ (the server holds the history), so placement must be a function of the definition, not of
  where an invocation happens to sit; nearest-wins would make the Harness that holds a `"none"` conversation an accident
  of authoring. Definition-wins also makes "which pod's logs" a function of the Agent alone.
- **The cohesive per-run log is solved by projection, not placement.** The cost of definition-wins — decisions vanishing
  from the log of the Workspace's Harness — is repaid by [ADR-0023](0023-the-harness-prints-the-conversation.md)'s echo:
  the Harness of the enclosing Workspace prints the run's narrative (admission + pick markers for remotely-hosted Turns,
  Emits, the backfilled preamble). Instance Harness log = every `"none"` conversation, instance-wide, interleaved (the
  less useful top-to-bottom read, accepted); Workspace log = everything that ran there plus the narrative of the run
  that owns it.
- **The Instance Custodian is a Custodian with no Sandbox — the one Harness shape, minus the Workspace.** Its three
  containers are those of each Custodian (ADR-0005): the Instance Harness, the Instance Effector and a `proxy`. No
  Sandbox pod, no `/work`, no attach step, no guest agent and no port for one, and no CA
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). No Workspace code runs for it
  anywhere: a `"none"` Agent has no Working tool. So it is behind no Fence
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and it lands where an ordinary pod lands
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)). Its Harness is
  composed by the same function as the Harness of a Sandbox's Custodian, and reaches its model and its remote MCP
  servers through the `proxy` beside it the same way, so the Harness has one shape and one path. That `proxy` holds what
  the `"none"` Agents name: the keys that their providers read, and the secrets of the remote MCP servers that they name
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)). It
  holds none of the Held secrets that a `workspace()` lists: a `"none"` Agent cannot execute code, so it has no way to
  use them. A `"none"` Agent names no stdio MCP server, because the Instance Custodian has no Sandbox to start one in.
  The Instance Effector holds the secrets of the Effects placed there (ADR-0068). The Orchestrator dials the pod by its
  stable name under the StatefulSet's headless Service, which publishes the pod's address also while the pod is not
  Ready or drains (`publishNotReadyAddresses`), and the pod's policy admits the Orchestrator alone. `jr2 up` makes the
  key pairs of the Instance Harness and the Instance Effector
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)).
- **The Instance Effector is a container of the same pod, not a pod of its own** (ADR-0068). It holds no conversation
  and runs no Agent. It holds real values and runs no code of an Agent. One pod has one rollout: the StatefulSet has no
  surge, so while the pod rolls an Effect's start waits for the new Effector, within the Effect's timeout, and an
  admission waits for the new Harness (below).
- **No image config at all.** Config is the wrong seat for an image: `jr2 up` builds and resolves every image it deploys
  ([ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md)), and the per-Workspace images (Sandbox Image, User
  Container) are static `workspace()` options carried by the Machine itself
  ([ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md),
  [ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md),
  [ADR-0005](0005-sandbox-pod-composition.md)). No config key names an image of the kit.

## The Instance Harness writes the titles of runs

With `titles: { model }` in the config, a run that got no title at its start gets one from that model
([ADR-0009](0009-cli-and-instance-interface.md)).

- **The Orchestrator asks after the start, and the run never waits.** The question is `POST /title` on the Harness's
  wire: the Workflow's name, the description of its Machine, and the run's input as JSON, with each long text cut. The
  Harness makes one call of the model, with no tool, and answers with one line. It keeps nothing: this is no
  conversation and no Submission. A run that ended before its title came gets it in its record.
- **A title that does not come costs nothing.** The Orchestrator asks again while the Harness is away or drains, for
  some minutes. It asks at most four at one time. It keeps no question over a restart. After that the run has no title
  and shows its ID, and the log has `action=title-failed`.
- **No title is asked for a run with no input**, because the model would have nothing that tells it from the others, and
  none for the run of a standing Workflow.
- **The model is the Instance's choice, in the config.** It is the one model that no definition names, because no
  Machine wants the title: a person who reads the list does. It gets its key as a `"none"` Agent's model does, and
  `jr2 up` checks it with the same preflight, so it must be able to call a tool, which a title does not need.
- **The input of each such run goes to that model's provider.** An Instance whose inputs must not go there names a model
  that may read them, or none.
- **Its cost is in no run's Usage** ([ADR-0087](0087-jr2-tells-what-it-does.md)): the Usage of a run is that of its
  Agents, and a title is no work of the Machine. The Harness prints one line for each title, `action=title`, with the
  model, the tokens and the cost, and without the title.

## The Instance Harness holds a conversation as long as its run, and frees the rest

The scaling review (R11, 2026-09-30) found the `conversations` map with no delete path: every Menu-only Agent instance
of every run stayed until the pod restarted, and the restart lost every conversation at once. The research that preceded
it checked Agent Substrate's own model against the primary sources: an actor is stateful, the platform snapshots its
memory and its `DurableDir` volumes and resumes it on any worker, and its control plane holds metadata and snapshot
pointers only; memory snapshots are tied to one template version, so the state with a documented path across a code
change is a volume the actor reloads on a cold boot. These decisions take that shape.

- **A conversation is persisted to a directory, and rebuilt from it on boot.** The Harness writes each conversation as
  it goes: jr2's own record — the stream log, the Settlements, the history messages, the conversation's MCP tools, in
  the wire's shapes — plus the engine part, in a folder the engine names (`engine/<name>`), which the record does not
  read. Today it is jr2's transcript (ADR-0027): `engine/pi/transcript.jsonl`, the pi-ai messages the model read and
  each Compaction. Rebuilding reads jr2's record first; an engine that cannot read the engine part (another engine,
  another version) continues from the history messages. The record is the contract; the engine part is not. A Submission
  in flight at the restart settles `failed` (the typed error `harness_restarted`, which the Agent's Actor reads as "Turn
  lost") on the rebuilt stream, so the Orchestrator reads a Settlement, not a 404, and the conversation's next Turn
  continues it.
- **A restart while the Agent's state is busy cuts the Turn and is no fault.** When the Agent's state is not at Rest —
  its pick is outstanding, or work it started in runs below it — or its pick's answer was read and never reached the
  model, the Agent's Actor raises no `agent.fault` for a restart: the Machine would route it and stop the work the Turn
  did not want stopped (ADR-0024). It waits for Rest, then re-admits the Agent on the same conversation, which the
  rebuilt Harness holds: a jr2 prompt ("Your previous turn was cut: the process that ran you restarted while the
  workflow was busy. The workflow did not stop. Continue your task from here.") with the answer as a `pick-answer`
  notice (`cut: true`) in the Briefing's Turn part, and the Allowed picks after it (ADR-0062). The re-admission asks the
  rebuilt Harness for the conversation first, as a continued Turn does: one it cannot read gets a `conversation-new`
  notice ahead of the answer, and the notices pending for the Turn ride along. In the rebuilt engine part the cut Menu
  call has no result; the Harness answers it in the history with jr2's text — the pick reached the workflow, which does
  not run it twice, and its result comes in the next message — before pi-ai would answer "No result provided", which
  reads as a failed pick. That text prints once in the rebuilt Harness's log, before its first prompt (ADR-0023). The
  Harness writes the calls' results to the engine part in the model's order, each when it and every result before it are
  complete, and a pick runs alone, after every call before it ends
  ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)'s order rule). So when a pick starts,
  the result of each call before it is in the engine part, and a pick was out only when it is the first call with no
  result. Every call after the first call with no result never started, or is a shared call (`read`, `grep`, `find`)
  that changes nothing and gave no result. Each one gets jr2's text "This call did not run: your turn ended before it
  started.", as an error result. A Menu call that an abort cut while the model was still writing it (the abort lands
  mid-stream) did not reach the workflow: the engine runs no call of a message the model did not finish. The Harness
  tells the two cuts apart by whether the call was delivered, read before it re-tags an aborted message so that pi-ai
  replays it: a call in a finished message keeps the text above, and a call in an aborted message gets jr2's text in the
  same form — the Turn was cut while the model was still writing this call, it did not reach the workflow, nothing ran,
  and the model may call it again if the newest "Allowed now" still lists it. That text prints once too, before the
  conversation's next prompt, in the same process or the next. The Harness reads whether a call was delivered off its
  message, not off a record of the POST, and that is the limit of the test: a SIGKILL of the Harness after the model
  finished the message and before the pick's POST reached the Orchestrator leaves a call that never reached the
  workflow, and the rebuilt Harness answers it with the restart's text. Closing that window needs a delivery record
  written before the POST, which is not built. A Menu call in a message that a provider error ended mid-stream
  (stopReason `error`) is neither cut: pi runs no call of such a message (pi-agent-core 1.4.0 `agent-loop.js` line 148
  returns after a message that ended `error` or `aborted`) and drops it from every later request (pi-ai 1.4.0
  `transform-messages.js` lines 172 to 180), so the Harness does not re-tag it and adds no answer for its call: an
  answer would be a tool result with no call before it, which the providers refuse. The pick did not reach the workflow,
  the Submission settles `failed` as any provider error does, and on the next request the model reads no trace of the
  call and is free to make it again. A poll takes the answer only while its connection lives: the killed Harness's last
  poll, still waiting at the Orchestrator, ends unanswered when its connection closes, so an answer that lands after the
  kill, and before the rebuilt stream reports the restart, is still unread. The same holds for the Harness of a
  Sandbox's Custodian, whose restart the watch sees (ADR-0021). A restart at Rest with nothing unread is the fault it
  always was. Only the Turn's OWN pick counts as unread: a pick of an earlier Turn on the same continued address, whose
  route left the Agent's state, was answered as a notice to this Turn, and a restart at Rest in this Turn is still the
  fault. A route that leaves the Agent's state ends the Turn while it waits, as any route does.
- **Both placements persist, to different volumes.** The Instance Harness to a PersistentVolumeClaim of its own; the
  Harness of a Sandbox's Custodian to an emptyDir of the Custodian pod that the `harness` container alone mounts, so a
  Harness container that restarts inside a living pod keeps its conversations. A Custodian pod that is gone takes the
  emptyDir with it: that Workspace is `Lost` (ADR-0021), and no conversation persistence should say otherwise. Nothing
  of a conversation is in the Sandbox.
- **The Instance Custodian is a StatefulSet of one, with a per-ordinal volume.** The value is the stable volume; the
  stable name is what N > 1 would pin a conversation to (the admission ledger already records its endpoint). N is a kit
  value, 1 until a measured need; never an HPA, which would kill conversations on a scale-down and land a continuation
  on a replica that never saw it. A rollout at N = 1 has no surge, so admissions are refused while the new pod starts;
  the Orchestrator already absorbs an admission refused at the connection (ADR-0042), so a rollout delays a Turn and
  faults nothing.
- **A rollout drains Turns.** On SIGTERM the Harness stops admitting, finishes the Turns it holds (the queued ones too),
  then exits; the pod's termination grace is the longer of a Turn's worst case and the Effector's own (ADR-0068). A Turn
  still generating or running a tool keeps that graceful wait. A Turn whose only pending work is an outstanding pick's
  poll — whatever the pick waits on: a Gate, an Effect, a child Machine — is cut at once, or as soon as it comes to
  that: its answer can wait on a human (a Gate), often the one who is stopping the Harness, so no grace period would
  help. The cut drops the poll unanswered (the answer stays unread at the Orchestrator), leaves the Menu call without a
  result, asks the model nothing more, and settles the Submission `failed`, `harness_restarted`, with everything queued
  behind it. To the Orchestrator it is a restart while the Agent's state is busy (the bullet above): the pick stays
  outstanding, and once the workflow is back at Rest jr2 re-admits the Agent on the same conversation with the answer,
  and the replacement Harness answers the cut call with jr2's text. The Turn of a guest harness
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md))
  answers its cut call with the same text itself, before the guest harness stops at the step boundary: the call's result
  is in Claude Code's session, which no Harness edits. The stopping Harness refuses an admission with a 503 before it
  reads or queues anything, and closes that connection, so the Orchestrator re-sends it on ADR-0042's ladder and the
  re-send dials the pod anew. The Orchestrator dials the pod by its stable name, which answers while the pod lives, also
  while it terminates — so reads keep answering and a `wait` on the draining pod still reads its Settlement. Readiness
  stays up (the probe is an exec probe of the Harness's own `/healthz`, which it keeps answering). The `proxy` beside it
  stops last: it serves until the Harness and the Effector have ended, so the drain keeps its Menu and its model to the
  end. A deploy loses no Turn and, with the volume, no conversation — as long as the drain and the replacement's start
  fit ADR-0042's window; a longer one faults the waiting admission with the Harness's own 503 words.
- **The Orchestrator states the live set; the Harness frees the rest.** After every restore and every 5 minutes (the
  Lease's cadence) the Orchestrator tells the Instance Harness which conversations its live runs hold — from the
  admission ledgers in memory, never from the store — and the Harness frees memory and files of every other one.
  Level-triggered, idempotent, a missed statement costs nothing, and a crashed Orchestrator's leftovers go at its next
  boot. No idle TTL: a run parked on a Gate for a day keeps its conversation, and nothing else can decide that. The
  Harness of a Sandbox's Custodian is not told; its Workspace's teardown frees everything.
- **The Orchestrator keeps holding handles only** (ADR-0007): no conversation state crosses to it. Storing sessions
  centrally and re-sending them to a fresh pod was considered and rejected — it is the design Substrate does not have,
  and it puts every Menu-only Turn's history on the single writer's path.

## Considered options

- **statelyai/agent (or any in-process decision actor).** Rejected above; the long form: every ADR from 0011 to 0029
  would stop being the single story of how models drive Machines, and the copy would be the lesser one — its picks
  bypass the Menu's guard-narrowing, its runs bypass the admission ledger, its failures bypass Settlement.
- **Unconditional ambient fallback** (no enclosing `workspace()` → Instance Harness, for every Agent). Rejected: a coder
  invoked outside its `workspace()` by mistake would have no Sandbox to run bash in, and would hold a conversation where
  no Workspace's teardown frees it, instead of failing loudly — precisely the mistake today's error catches. The
  fallback is gated on `workspace: "none"`; everything else keeps the loud error, now sharper ("agent `x` has
  `workspace: "write"` — invoke it inside a `workspace()`").
- **Nearest-wins placement** (a `"none"` Agent invoked inside a `workspace()` runs on that Workspace's Harness).
  Genuinely attractive — the log of the Workspace's Harness stays the one coherent story with zero new mechanism — and
  rejected on the continuation amnesia above plus three lesser costs: decisioner turns die with workspace churn, share
  limits with builds, and scatter one Agent's history across pods. The log story it bought is recovered by ADR-0023's
  echo.
- **On-demand pod per workspace-less run.** Rejected: pays pod-start latency on the path whose whole point is a fast
  pick.
- **Hosting the Turn in the Orchestrator process.** Rejected: no pod logs, and it crosses the line the architecture
  draws hardest — the Orchestrator holds handles; models act remotely.
- **A host-local dev Harness.** Considered as a dev story and dropped when the premise died:
  [ADR-0019](0019-one-converging-command-against-the-current-context.md) removed `jr2 dev` — there is no host dev mode
  to serve. Local development of a decisioning workflow is `jr2 up` against kind, where the Instance Harness converges
  like everything else; an instructions tweak rides the next admission, no image build. The stub Harness keeps its one
  job: a test fixture reached by explicit `endpoint`.

- **The Orchestrator calls the model for a title itself.** Rejected: it would need the key of a provider, which only a
  `proxy` holds (ADR-0059), and a client of each provider, which only the Harness has.
- **An Agent of the Machine, or a step of each Workflow, writes the title.** Rejected: each author would write it again,
  and the list of an Instance needs it for the Workflows that did not.

## Consequences

- **The Agent's resolution grows one arm**: explicit `endpoint` (tests; a host with Harness keys refuses it, ADR-0058) →
  `workspace: "none"` → Instance Harness (dialed at the Instance Custodian's stable name) → enclosing `workspace()`'s
  ambient handles → loud error naming the definition's `workspace` value.
- **A `"none"` conversation survives the Instance Custodian pod's restart**: the StatefulSet restores the endpoint and
  the volume restores the history. A Turn in flight at the restart settles `failed`; nothing is continued silently — a
  Turn whose state is busy is re-admitted with a prompt that says it was cut.
- **An instance with no `"none"` definitions and no `titles` deploys no Instance Harness.** The first
  `agent({ ..., workspace: "none" })` that a Machine carries brings it, with no config.
- **An instance with no Workspace has nothing behind a Fence**, and `jr2 up` runs the Fence's Trial all the same when
  there is an Instance Custodian (ADR-0084): the Instance Custodian's own policy, which admits the Orchestrator alone,
  needs a network that enforces a policy.
- **The harness conformance suite (ADR-0027) holds the Menu-only shape**: a Turn whose definition withholds every
  Working tool, settled by pick alone — no infra, same scripted provider.
