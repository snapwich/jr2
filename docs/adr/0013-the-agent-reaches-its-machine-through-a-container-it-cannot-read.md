# The Agent reaches its Machine through a container it cannot read

An earlier cut put the Agent's tool surface on the Orchestrator (`/mcp/:instanceId`), which meant an Agent must dial
**into** the control plane to drive its Machine. Validating the workspace slice on kind (2026-07-12) showed that leg did
not exist and could not be safely built as specified: an Agent that can reach the delivery API can deliver to **any**
registration in its run, including its own human-review Gate. The fix is not to hide the API from the Agent. Working
tools give the Agent code execution in its Sandbox, so it can reach whatever a credential there can reach. The fix is
where the credential lives: outside the Sandbox, in a container that the Agent executes nothing in. That container is
the Harness, in the Sandbox's Custodian
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). The Orchestrator speaks no
MCP, and keeps one HTTP surface over the registration table it already has
([ADR-0011](0011-workflow-defined-events.md)).

## The enabling fact: the Harness reads its Menu per Submission

Each Submission, the Harness reads `GET /agents/<iid>/surface`: the Agent's Menu, which it presents to its model as
tools named `mcp__jr2__<event>` (shipped instructions and the printer's prefix-stripping depend on that name;
[ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md) states it as explicit jr2 code, never
written by users). The Harness names the iid itself, so nothing has to _learn_ which turn is live: no push channel, no
`placement → active turn` index. The same read carries the Turn's Allowed picks, which the Harness states in the
Briefing; the Menu itself is fixed for a conversation
([ADR-0029](0029-a-menu-is-fixed-for-a-conversation-and-a-turn-is-told-its-allowed-picks.md)), so no `list_changed` push
is needed either (ADR-0006).

## Decision

- **The Harness carries the Agent's Menu, and holds the key that makes it work.** The Harness is outside every Sandbox
  (ADR-0076). It makes five calls to the Orchestrator for an Agent, each signed with the Harness's own key
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md),
  [ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)):

  ```
  GET  /agents/<iid>/surface          the Menu
  POST /agents/<iid>/events           a pick
  GET  /agents/<iid>/deliveries/<id>  an outstanding pick's answer
  POST /agents/<iid>/notices          a step boundary's notices heard
  POST /agents/<iid>/conversation     a batch of the conversation's entries (ADR-0023)
  ```

  The Agent's programs run in the Sandbox, which holds no key to the Orchestrator and cannot reach it
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). So the Agent's sole way to its Machine is its
  model's tool call, through a container whose key it cannot read. That is what makes ADR-0006's "the Agent never steers
  the workflow" **enforced** rather than advertised. An Agent with a guest harness is the exception: its harness runs in
  the Sandbox, so Workspace code can write on the harness's stream and act as the Agent while a Turn is open. That
  Agent's pick is not certain to be its model's (ADR-0086).

- **The Harness presents the Menu to its model itself.** No MCP server serves the Menu, and no MCP client reads it.
  `menu.ts` turns each accepted event into a Menu item, with the event's JSON Schema as its parameters, and turns a pick
  into one `POST …/events`, and, for an outstanding pick, the polls of its delivery, inside the same tool call. A pick
  runs alone, after every call before it in its model answer ends
  ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)'s order rule), and only the first pick
  of a model answer runs. It imports nothing from pi: `menu-tools.ts` gives each item to pi as a tool. A guest harness
  gets the same items from the Harness over its own stream
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)): a
  second presenter over the same `menu.ts`, not a second Menu. The receipt comes back as prose
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)). A 404 on the surface is a Turn that is
  over, and it is never prompted ([ADR-0026](0026-a-turn-that-is-over-is-never-prompted.md)).
- **The Orchestrator hosts no MCP, and judges every pick.** The registration table stays the one internal primitive; it
  keeps two thin HTTP surfaces, neither of them MCP:

  ```
  # human / Hook / CI — the Gate resource of ADR-0011, a Caller's (ADR-0078)
  GET  /runs/:id                       → open gates: accepts + schemas + acceptsNow + meta  [answer]
  POST /runs/:id/gates/:gate/events    → validate + deliver, or 409                   [answer]

  # the Agent's, from its Harness
  GET  /agents/:iid/surface            → Menu + Allowed picks + schemas + semantics [the Harness's key]
  POST /agents/:iid/events             → validate + deliver → the receipt, or 409  [the Harness's key]
  GET  /agents/:iid/deliveries/:id     → an outstanding pick's answer, long-polled [the Harness's key]
  POST /agents/:iid/notices            → the notices a step boundary appended, heard (ADR-0062) [the Harness's key]
  POST /agents/:iid/conversation       → a batch of the conversation's entries (ADR-0023)  [the Harness's key]
  ```

  The receipt is `{ delivered, event, moved, turnComplete, allowed, deliveryId }`. A pick the workflow is still running
  when the POST answers (it moved the workflow to work inside the Agent's state,
  [ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)) is `outstanding`, and `deliveryId` addresses
  its answer: `GET /agents/:iid/deliveries/:id` holds up to about 25 s and answers either `outstanding` (ask again) or
  the receipt with `answered`, the Allowed picks read after the route, and the answer. A child that replied inside the
  pick's own send and left the workflow at Rest makes the POST receipt itself the `answered` one. A stopping or parked
  Orchestrator answers the poll 503, never 404, which says the Turn is over; the delivery is scoped to the placement
  that its registration had when the pick was made, because the answer outlives a registration that a route out of the
  Agent's state ends. A pick while one is outstanding, or while the Agent's state is busy, is answered
  `409 { refused: "outstanding", outstanding?, allowed: [] }` and nothing is delivered. Lookup, validation, delivery and
  lifecycle are implemented once, in the table. The key's placement, the live registration, and the event's name and
  payload are judged here and nowhere else; the Harness decides nothing about a pick. Neither surface takes a body that
  carries `sender`: the table writes it on every delivered event (ADR-0011), so a client that posts it (the Harness,
  `jr2 send --input`) is answered 400. The gates surface answers `{ ok: true }` when the run took the send, and only
  then; a send the run would not take now (its selection holds another party's writing, or no writing would move on this
  payload, ADR-0015, ADR-0029) is answered `409 { error, acceptsNow }` and nothing is delivered. `jr2 send --gate`
  prints that error, which names what the Gate takes now, and exits 1.

- **A key, because the boundary is otherwise theater.** A network rule bounds where a pod may talk. Only a key bounds
  what a caller may do.
  - **The control credential: the key of a placement's Harness.** The Orchestrator reads a Harness's public key from the
    status of its Workspace object, or from its config for the Instance Harness (ADR-0058). A call that it signs
    authorizes exactly: read and deliver to agent registrations **whose placement is this one** and whose slot is the
    slot that the Harness states for the conversation (ADR-0076). It opens no other route. It does not reach a Gate: a
    Gate refuses the control credential of each Harness. It does not reach a registration of another placement.
  - **Instance token**: the human/CLI credential for Gates and run control. Minted into an in-cluster Secret at
    `jr2 up`; the CLI reads it over the kube API (RBAC is the gate) while port-forwarding the Service
    ([ADR-0019](0019-one-converging-command-against-the-current-context.md)). It is one Caller among others: a named
    Caller token, a JWT and a Hook reach Gates within their scopes
    ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)). No Caller holds a
    control credential.
  - **The Instance-token door.** The Instance token may also read any Agent's surface and deliver to it
    (`GET /agents/:iid/surface`, `POST /agents/:iid/events`), because it is the operator. That is the operator speaking
    AS the Agent: it reads the Agent's Menu and Allowed picks and its picks are judged as the Agent's (they carry the
    Agent's sender, ADR-0011), and no audience filter applies, so it can send a pick no Gate's caller may send
    ([ADR-0015](0015-authoring-surface-absorbs-the-mechanism.md)). It is deliberate (it is how the e2e tier stands in
    for an Agent), and it adds no party: neither `jr2 send` nor the Console offers it, and a Harness's key never opens
    it for a registration that is not its own.
  - An agent registration records its placement **ambiently**: `agentRun` resolves the enclosing `workspace()` and
    records the name of its Workspace object, or `instance` (ADR-0016), so forgetting to pass it is unrepresentable. A
    key for the whole run in place of one for the placement would be exploitable: derivable iids plus readable ticket
    ids would let one feature's Harness, if it had a fault, inject a `review_verdict` into another feature's reviewer.
    Within one Sandbox several Agents share a Harness
    ([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)); there ADR-0076 keeps the key where no
    Workspace code runs, so a coder's code cannot act as the reviewer beside it.
- **Reachability.** The Orchestrator is always in-cluster (ADR-0019), so the route home is **Service DNS**: each Harness
  is told the Orchestrator's URL in its env. The NetworkPolicy of a Custodian permits it, and a Sandbox's does not
  (ADR-0084).
- **A Machine-answered tool result is the held answer, for every pick that runs work.** No def declares it: a pick whose
  target runs something inside the Agent's state is outstanding until the workflow is back at Rest, and the Harness
  polls its delivery inside the one tool call (ADR-0002, ADR-0024). The gates surface answers `{ ok: true }` for a send
  the run took and 409 for one it would not: external callers need no receipt. `deferred` is retired (ADR-0006). `poll`
  is still in the model and the surface listing still ships each def's `semantics`; registering a `poll` def **fails
  loudly as unimplemented** (a silent downgrade to `ack` would be a lying tool contract), and the Harness refuses a turn
  whose surface offers one.

## Considered options

- **Agent talks to the Orchestrator directly** (the original cut, plus a callback URL). Rejected: the credential lands
  in a container where the Agent has code execution, so the Agent can deliver `approve` to its own human-review Gate: it
  merges its own PR. The tool menu is advisory once you hold the key to the API.
- **A jr2-owned Adapter container that serves the Menu over MCP on loopback and holds the token.** It meets the claim,
  but a whole container, image and package exist to translate two HTTP calls into MCP and back. The Harness is itself a
  container that the Agent executes nothing in, so the translation has no reason to live outside it.
- **The Orchestrator serves MCP.** Rejected: it keeps the MCP transport and its session handling in the control plane
  and on both ends, to carry two plain HTTP calls.
- **A uniform `/registrations/:address` API** for every caller. Rejected: it dissolves the run-scoped, discoverable Gate
  resource ADR-0011 designed on purpose (a hooked Gate's handler matches its own `meta.pr`; `GET /runs/:id` lists open
  decisions) in exchange for aesthetic symmetry.

## Consequences

- **No Secret carries an Agent's control.** The Orchestrator derives its own key for a placement, and a Harness makes
  its own (ADR-0058), so nothing is written for a Sandbox that must be reaped with it.
- **The control plane speaks no MCP.** The Orchestrator and the CLI carry no MCP dependency, and no MCP carries the
  Menu. The Harness and the Instance Effector speak MCP only as clients of an author's servers
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)).
- **The `@kind` e2e tier owns the Harness → Orchestrator leg.** A Custodian's Harness calls its tool for real, so a
  broken leg is a red test; a connection to the agent routes that proves no key, or the key of another placement, is
  refused; and an Agent's `bash` gets no answer from the Orchestrator's address. The mechanics tier plays
  `/agents/:iid/*` from the host, which is honestly simulating the Harness's Menu, not an Agent.
- **Per-agent identity within one Sandbox is ADR-0076.** A credential that an Agent's code could read would let one
  Agent in a shared Sandbox deliver a pick as another, and ADR-0075 makes a shared Sandbox normal. The Harness states
  each conversation's slot, and the Orchestrator checks it on the whole `/agents/:iid/*` set. The `@kind` tier has the
  sibling cases: a coder's `bash` finds no control credential, and code it plants that the reviewer's own `bash` runs
  cannot deliver a pick as the reviewer.
- **The network is a second layer, not the control.** The Fence keeps each Sandbox from the Orchestrator, and a
  Custodian's policy admits the Orchestrator alone to its Harness (ADR-0058, ADR-0084). The Orchestrator itself is
  reachable on the cluster's network, and there only a Harness that proves its key or a Caller's credential does
  anything.
- **The Harness wire is authenticated in the other direction too.** The Orchestrator proves the key that it derives for
  the placement on each connection to a Harness (ADR-0058).
- **Callers without kube credentials are ADR-0078's.** The Instance token rides kube RBAC for anyone with cluster creds;
  a Caller without them (`--url` mode, a browser, a Hook) holds a named token, a JWT or a Hook's signature.
