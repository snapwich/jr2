# The kit ships Machines, and a shipped Machine leaves its parts Open

The kit's only worked Machines lived in `examples/`: two model Instances, one of them (`coding`) four workflows deep,
written against surfaces three ADRs old, runnable by nobody but the author, and installable by no one — an example is
copied, never imported. ADR-0049 had already settled that "a package exports a Machine, nothing beside it" and ADR-0019
that "reusable work is published as npm packages", yet the kit itself shipped none, so the packaged-Machine story had no
first instance to hold it honest. The grill of 2026-09-14 replaced the examples with a package, and in doing so found
the one part ADR-0049/0051 left a package unable to leave unsaid: **the model.**

## Decision

- **The kit ships Machines as `@jr2/machines`.** A fourth published package beside
  `@jr2/{cli,orchestrator,agent-protocol}` (ADR-0043), on the same release train, exporting named Machines from its
  index: `import { task } from "@jr2/machines"`. It ships Machines and never Workflows — a Workflow is the name an
  Instance registers a Machine under, and only the Instance's `workflows/` file can do that (GLOSSARY.md, ADR-0009).
  Rejected: `@jr2/workflows` — it names exactly the thing the kit does not ship, and `workflow` is on Machine's
  avoid-list for the reason ADR-0049/0050 lean on the distinction.
- **`@jr2/machines` authors against the consumer's `@jr2/orchestrator`: peer dependencies, no regular ones.** Every part
  a Machine carries is keyed in maps `@jr2/orchestrator` holds (vocabulary.ts, parts.ts) and in `xstate`'s own `provide`
  and `isMachine`; a second copy of either is a Machine whose Menus are empty and whose Gates accept nothing, with no
  error anywhere. `peerDependencies: { "@jr2/orchestrator": <exact kit version>, xstate, zod }` states the fact and is
  the shape a user's own Machine package copies. Rejected: regular deps at the exact version — dedupe makes it work by
  the accident of equal versions and installs two copies silently on skew.
- **A shipped Machine leaves its parts Open, and Open widens from the Repo Slot to the Agent's model.** ADR-0051's
  `open` sentinel — "a consumer's to bind, with `customize`" — applies unchanged to the one part a package cannot
  honestly fill: `agent({ model: open, instructions })`. The `jr2 up` walk reports an Open model beside Open Repo Slots
  and refuses the converge naming the `customize` line that binds it; the Agent actor refuses to admit a Turn whose
  definition is still Open, as the second fence. `AgentDefinition` stays the wire type with `model: string` — a Symbol
  does not ride a Turn — and `agent()` takes a declaration whose `model` is `string | typeof open`. The sentinel becomes
  `Symbol.for("jr2.open")`. Rejected: a stock default model — the kit picks a vendor in a published package, and a user
  who never reads the file spends money on a model they did not choose, silently, which is the failure class `jr2 up`
  exists to make loud. Rejected: a Machine factory `task({ model })` — ADR-0049 settled that a package exports a Machine
  and retunes with `customize`, and a factory reopens that.
- **Open widens to an Effect's url, argv, MCP server and tool, and secret, bound once.** A package cannot know the host
  its `http` Effect calls, the program its `command` runs, the MCP server and tool its `mcp` Effect calls
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)), or the secret its
  composer spends, so it may leave each Open: `http({ method, url: open, auth, input, request })`,
  `http({ method: "PUT", url: open, body: file(path) })`, `command(open, { secrets, pin })`,
  `mcp.call(open, open, { input })`, and `secret(open)` in place of a secret's name. The url, the argv, an `mcp`
  Effect's server and tool, and the secret's name are the Open parts of an Effect that exist; everything else the
  definition says is the package's as written — the method, the headers, the auth and the secrets they name, the input,
  `request`, the env, `secrets`, `pin` — and is checked when the Machine is built. `secret(open)` is taken by `bearer`,
  `basic` (the user or the password), a header's value, and a command's `secrets`, as its value or its `.path`; in a url
  it is refused when the Machine is built ("leave the whole url Open"), since a url that carries a secret is left Open
  whole (below). The text of a `{ to, text }` file of a command does not take it in this version. The `uses` of a Query
  takes no definition with an Open part
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). An Effect takes one Open
  secret: a second `secret(open)` in one definition is refused when the Machine is built ("an Effect takes one Open
  secret"); the one `secret(open)` may stand in several places, a value and its `.path`. An Effect that names an Open
  secret is placed as one that names a secret is — a credentialed command in a Command pod, an `http` where its body
  places it — before the name is known. The composer binds the parts with
  `customize(machine, { effects: { <slot>: { url } } })`, `{ argv }`, `{ secret }`, `{ server }` or `{ tool }`, and an
  Effect with two Open parts takes one object with both keys (`{ url, secret }`, `{ argv, secret }`,
  `{ server, tool }`): a url is a string or a `text` with a secret in its path, an argv is the usual list, and a secret
  is a name that obeys `secret()`'s own rule — it is the secret's file in the Effector's mount (ADR-0068) — and a server
  is a name of the `mcp` block of `jr2.config.ts`, whose secret is the server's own, so an `mcp` Effect takes no
  `secret(open)`
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)). The
  type of `effects` is the intersection of the Open parts' bindings, so a binding that leaves one of them unbound is a
  compile error, as an unbound url is; at run time, a binding that leaves one unbound gives an Effect still Open in it,
  which a later `customize()` may bind. Each is bound ONCE, to a value: never a mapper over the door, so a host is fixed
  in the definition or bound before any run, and no run chooses one, nor a secret. Binding builds the Effect again with
  its constructor, with the bound name in every place `secret(open)` stood, so a bound part meets every rule the
  constructor checks — a literal host, no secret in a query, a non-empty argv, a secret's name — and the bound Effect is
  the one the same definition written with that name gives; `jr2 up` reads it as written: the placement, the secrets it
  names, and the Effector's match of hosts
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)) are the bound ones, and the
  bound secret is placed only in that Effect's Effector, as a named secret is. Only an Open part is offered: a part the
  author fixed is no key of `effects` and is refused at the call, and a part bound once is fixed from then on, so a
  second composer cannot move it. `effects` reaches through `workspace()`'s body, `pool()`'s worker and a composed
  Machine's `actors`, as `agents` does, typed off the slot's logic. An Open argv's slots are the composer's, so the load
  walk counts every pick param as read by it when the Machine is built, and `customize()` runs the walk's pick-param
  check again once the argv is bound — a param the bound argv does not read is refused there, and a warning it gives for
  the bound argv is the bound Machine's, as it is the same Machine's written with that argv: the bound Machine gets a
  config of its own, which carries those warnings
  ([ADR-0049](0049-a-machine-carries-its-parts-and-composes-by-invoke.md)), so a copy `provide()` makes of it — a run's
  — keeps them, and the Open Machine keeps its own. The compiler's check does not reach a bound argv: an Open argv's
  input is one string per key, so nothing at build or at `customize()` checks that the invoke supplies each slot the
  bound argv names, and a slot it does not supply faults when the Effect starts — its state's `onError`, with nothing
  run. The `jr2 up` walk reports an Open Effect beside Open Repo Slots and Agents and refuses the converge naming the
  `effects` line — `{ effects: { <slot>: { secret: "<name>" } } }` for an Open secret, one object with both keys for an
  Effect with two Open parts, `{ effects: { <slot>: { server: "<name>" } } }`, `{ tool: "<tool>" }` or both for an `mcp`
  Effect, with only its Open keys; the Effect refuses to run while Open, as the second fence — its state's `onError`,
  with nothing sent and no ledger row. The Open part is the whole url, the whole argv, an MCP server's name or a tool's
  name, or the secret's name.
- **Open widens to a hooked Gate's look, which only warns.** A package writes the Hook handlers of its Gate slots for
  each forge that it supports, because a forge's payload is public, so a handler is never Open. It imports the Hook kind
  of each forge that it hears, for the payload types, and it has `@jr2/orchestrator`, which holds the kinds, as a peer
  dependency ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)). Which Hooks of
  those kinds exist is the Instance's config. A look needs a url and a token, so a package leaves `look: open`, and the
  composer binds it once, to a look or `"none"`, with `customize(machine, { gates: { <slot>: { look } } })`, which can
  also add, replace or remove a handler by kind and event key ([ADR-0011](0011-workflow-defined-events.md)). An Open
  look that nobody binds is the one Open part that `jr2 up` does not refuse: it warns, as it warns about a hooked Gate
  with no look, because the Gate still works when a person answers it with `jr2 send`.
- **The per-run Dial is the escape hatch, not the default.** A shipped Machine's door may carry `model` and
  `thinkingLevel` (ADR-0018's two Dials) and fold them into each invoke's input; the bound definition is what `jr2 up`
  preflights, the door value overrides it for one run's Turns. Nothing in jr2 changes for this — it is the Machine's own
  four lines.
- **The first Machine is `task`: one prompt, one Workspace, one human says done.** Door
  `{ prompt, branch?, model?, thinkingLevel? }`, branch defaulting to `jr2/task-<instance id>`, where `<instance id>` is
  the seed Instance ID of the run (`instanceId` in `jr2 status`), not the run id; the Repo Slots Open as a map
  (`repos: open`, ADR-0051) — the consumer names them, and the order is `task`'s own convention, since jr2 gives no slot
  a meaning: the first is where the coder works, any others are checkouts the first Turn frames for the coder to read;
  one Agent `coder` with an Open model. `working` invokes `coder`; its `finish { summary }` parks at the `review` Gate
  (meta: summary, branch, worktree), as does a terminal `agent.fault` (meta: reason). `approve` reaches the final state
  and tears the Workspace down; `request_changes { notes }` **continues the same conversation** (`continue: true`,
  ADR-0057) — one human steering one Agent wants the Agent to remember what it did, unlike ADR-0049's coder⇄reviewer
  rounds, each a fresh conversation on purpose. No round cap: the human is the cap. Rejected: a per-run Repo on the door
  — a packaged door cannot enumerate the Instance's repos, and "a Workflow is a name" reads best when the name means "a
  prompt against THIS repo". Rejected: a named `target: open` slot — the body reads the first checkout the handles
  carry, never `repos.target`, so the name claimed a shape the body did not have and shut out the one thing a task
  commonly wants beside its repository: another checkout to read.
- **The Machine does not push.** ADR-0005/0053: the Agent holds no credential and the push url is the caller's own
  spelling with the caller's own credential. The Gate park is the inspection window — exec in, review, push, then
  `approve`, and unpushed commits go with the pod, as ADR-0012 always said. A credentialed push out of the pod is a
  decision of its own, not this one.
- **`examples/` retires; `templates/default` is the one Instance in the checkout.** The scaffold's model moves from
  `examples/starter` to `templates/default` — the folder documents what an Instance looks like and is what `jr2 init`
  renders, kept byte-equal to the CLI's inline templates by the existing drift test, since an installed CLI cannot read
  a repo-root folder (ADR-0043). `templates/` is plural because a later `jr2 init --template <name>` is the obvious next
  step. The scaffold stays `ping`-only — the `@dist` tier's contract is a fresh instance that runs before any provider
  or repo exists — and `ping.ts`'s prose shows the `@jr2/machines` move as the next step instead of an inline `agent()`
  sketch. `examples/coding` is deleted whole, `jr.ts` included;
  [An Agent in a Sandbox](../site/get-started/an-agent-in-a-sandbox.md) shows `task` in its place.

## Consequences

- **Every Machine in `@jr2/machines` ships with a `@kind` scenario.** These are for end users, and the only proof a
  shipped Machine works in jr2 is the stock Harness driving it in a real Sandbox. `e2e/kind-instance` registers each one
  the way a consumer would — `customize(task, { repos, agents })` over the tier's fixture repo and scripted model — and
  the scenario walks its Gates. The socket-free mechanics test beside the Machine covers the default `pnpm -r test`
  gate; it does not stand in for the scenario.
- `@jr2/machines` joins the `PUBLIC` list in `publish.test.ts` and the guard loop in `scripts/dist-publish.sh`; the
  `@dist` tier publishes it to verdaccio, so its pack and `files:` list execute there even though no `@dist` scenario
  runs it.
- GLOSSARY.md gains **Open** as a term, and the Workflow entry says the kit ships Machines. Eleven earlier ADRs cite
  `examples/`; the citations are retargeted in place.
- A `customize` that binds a model is now the common consumer line, not the exotic one; `jr2 up`'s refusal for an Open
  Agent prints it, as it does for an Open Repo Slot and an Open Effect (its `effects` line).
- No Machine in `@jr2/machines` leaves an Effect Open yet; `task` carries no Effect.
- Two copies of one Machine spend two teams' secrets: each composer binds the Open secret, or a url that carries one in
  its path, with its own. A labelled form for two Open secrets in one Effect can be added later without changing the
  unlabelled one.
- The `triaged-task` mechanics test went with `examples/coding`, and the cross-Machine conversation pin it exercised
  went with ADR-0057; the `@kind` `consulted`/`advised` fixtures hold Instance Harness placement.
