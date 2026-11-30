# The Agent reaches its Machine through a container it cannot read

An earlier cut put the Agent's tool surface on the Orchestrator (`/mcp/:instanceId`), which meant an Agent must dial
**into** the control plane to drive its Machine. Validating the workspace slice on kind (2026-07-12) showed that leg did
not exist and could not be safely built as specified: nothing passed a callback URL into a Sandbox, `jr2 dev` bound
loopback, and — the real problem — an Agent that can reach the delivery API can deliver to **any** registration in its
run, including its own human-review Gate. The fix is not to hide the API from the Agent. Working tools give the Agent
code execution in the Harness container, so it can reach whatever the Harness can reach. The fix is where the credential
lives: outside the Sandbox, in a container that the Agent executes nothing in — the **Custodian**
([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). The Orchestrator speaks no MCP, and
keeps one HTTP surface over the registration table it already has ([ADR-0011](0011-workflow-defined-events.md)).

## The enabling fact: the Harness reads its Menu per Submission

Each Submission, the Harness reads `GET /agents/<iid>/surface`: the Agent's Menu, which it presents to its model as
tools named `mcp__jr2__<event>` (shipped instructions and the printer's prefix-stripping depend on that name;
[ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md) states it as explicit jr2 code, never
written by users). The Harness names the iid itself, so nothing has to _learn_ which turn is live — no push channel, no
long-poll, no `sandbox → active turn` index, no second inbound port on the pod. The same read carries the Turn's Allowed
picks, which the Harness states in the Briefing; the Menu itself is fixed for a conversation
([ADR-0029](0029-a-menu-is-fixed-for-a-conversation-and-a-turn-is-told-its-allowed-picks.md)), so no `list_changed` push
is needed either (ADR-0006).

## Decision

- **The Custodian carries the Agent's Menu, and holds the credential that makes it work.** It is one part of the
  Instance, outside every Sandbox (ADR-0059, [ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). A
  Sandbox has two tokens, its **Sandbox tokens**: the **control token** and the **fetch token**, which the Custodian
  alone holds; no container of a Sandbox mounts them. The Harness process holds the control token's Stand-in, which is
  secret: a file that no process it confines can read, in no child's env
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). The fetch token's Stand-in
  is public, `jr2-held-JR2_SANDBOX_TOKEN`, and `jr2-upload-pack` holds it as a constant. The Harness reaches the
  Orchestrator only through the Custodian: the agent routes are HTTPS to a name of jr2's own, whose certificate no
  process in the Sandbox can make (ADR-0076), and the fetch reaches the Custodian through the Fence too. The Custodian
  forwards six routes, with each route's own token put in place of its Stand-in, and answers every other route itself:

  ```
  GET  /agents/<iid>/surface          the Menu                            → the Orchestrator
  POST /agents/<iid>/events           a pick                              → the Orchestrator
  GET  /agents/<iid>/deliveries/<id>  an outstanding pick's answer        → the Orchestrator
  POST /agents/<iid>/notices          a step boundary's notices heard     → the Orchestrator
  POST /agents/<iid>/conversation     a batch of the conversation's entries (ADR-0023) → the Orchestrator
  POST /fetch                         the ask (ADR-0053), for THIS pod's Sandbox → POST /sandboxes/<name>/fetch
  anything else                       404
  ```

  So the Agent's sole control-plane peer is a container it can reach but whose credential it cannot read. That is what
  makes ADR-0006's "the Agent never steers the workflow" **enforced** rather than advertised.

- **The Harness presents the Menu to its model itself.** No MCP server serves the Menu, and no MCP client reads it.
  `menu.ts` turns each accepted event into a Menu item, with the event's JSON Schema as its parameters, and turns a pick
  into one `POST …/events` — and, for an outstanding pick, the polls of its delivery, inside the same tool call. The
  engine runs one model answer's calls in the model's order
  ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)), and only the first pick of a model
  answer runs. It imports nothing from pi: `menu-tools.ts` gives each item to pi as a tool. A harness that only speaks
  MCP would get a second presenter over the same `menu.ts`, not a second Menu. The receipt comes back as prose
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)). A 404 on the surface is a Turn that is
  over, and it is never prompted ([ADR-0026](0026-a-turn-that-is-over-is-never-prompted.md)).
- **The Orchestrator hosts no MCP, and judges every pick.** The registration table stays the one internal primitive; it
  keeps two thin HTTP surfaces, neither of them MCP:

  ```
  # human / Hook / CI — the Gate resource of ADR-0011, a Caller's (ADR-0078)
  GET  /runs/:id                       → open gates: accepts + schemas + acceptsNow + meta  [answer]
  POST /runs/:id/gates/:gate/events    → validate + deliver, or 409                   [answer]

  # the Agent's, through the Custodian
  GET  /agents/:iid/surface            → Menu + Allowed picks + schemas + semantics [control token]
  POST /agents/:iid/events             → validate + deliver → the receipt, or 409  [control token]
  GET  /agents/:iid/deliveries/:id     → an outstanding pick's answer, long-polled [control token]
  POST /agents/:iid/notices            → the notices a step boundary appended, heard (ADR-0062) [control token]
  POST /agents/:iid/conversation       → a batch of the conversation's entries (ADR-0023)  [control token]
  ```

  The receipt is `{ delivered, event, moved, turnComplete, allowed, deliveryId }`. A pick the workflow is still running
  when the POST answers — it moved the workflow to work inside the Agent's state
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)) — is `outstanding`, and `deliveryId`
  addresses its answer: `GET /agents/:iid/deliveries/:id` holds up to about 25 s and answers either `outstanding` (ask
  again) or the receipt with `answered`, the Allowed picks read after the route, and the answer. A child that replied
  inside the pick's own send and left the workflow at Rest makes the POST receipt itself the `answered` one. A stopping
  or parked Orchestrator answers the poll 503, never 404, which says the Turn is over; the delivery is scoped to the
  Sandbox its registration had when the pick was made, because the answer outlives a registration that a route out of
  the Agent's state ends. A pick while one is outstanding, or while the Agent's state is busy, is answered
  `409 { refused: "outstanding", outstanding?, allowed: [] }` and nothing is delivered. Lookup, validation, delivery and
  lifecycle are implemented once, in the table. The token's scope, the live registration, and the event's name and
  payload are judged here and nowhere else; the Custodian forwards and decides nothing about a pick. Neither surface
  takes a body that carries `sender`: the table writes it on every delivered event (ADR-0011), so a client that posts it
  — the Harness, `jr2 send --input` — is answered 400. The gates surface answers `{ ok: true }` when the run took the
  send, and only then; a send the run would not take now — its selection holds another party's writing, or no writing
  would move on this payload (ADR-0015, ADR-0029) — is answered `409 { error, acceptsNow }` and nothing is delivered.
  `jr2 send --gate` prints that error, which names what the Gate takes now, and exits 1.

- **Bearer tokens, because the boundary is otherwise theater.** An Agent's `curl` reaches the Custodian by the same path
  as the Harness, from the same Sandbox, so no network control can tell the two apart. Only authentication closes this.
  - **Control token and fetch token** — minted per Sandbox at provision (signed names, so re-provision after a restart
    yields the same tokens), and held by the **Custodian only**, outside every Sandbox (ADR-0059). User
    `harness.env`/`envFrom` land on the Harness container, never the Custodian. The control token authorizes exactly:
    read and deliver to agent registrations **whose Sandbox is this one** and whose slot is the slot the Harness states
    for the conversation (ADR-0076). The fetch token authorizes exactly: ask for this Sandbox's fetch. The Orchestrator
    accepts each token only on its own routes. Neither reaches a Gate: a Gate refuses every principal of an Agent.
    Neither reaches another Sandbox. A Stand-in is refused on every route.
  - **Instance token** — the human/CLI credential for Gates and run control. Minted into an in-cluster Secret at
    `jr2 up`; the CLI reads it over the kube API (RBAC is the gate) while port-forwarding the Service (ADR-0019). It is
    one Caller among others: a named Caller token, a JWT and a Hook reach Gates within their scopes
    ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)). No Caller is a
    principal of an Agent.
  - **The Instance-token door.** The Instance token may also read any Agent's surface and deliver to it —
    `GET /agents/:iid/surface`, `POST /agents/:iid/events` — because it is the operator. That is the operator speaking
    AS the Agent: it reads the Agent's Menu and Allowed picks and its picks are judged as the Agent's — they carry the
    Agent's sender (ADR-0011) — and no audience filter applies, so it can send a pick no Gate's caller may send
    ([ADR-0015](0015-authoring-surface-absorbs-the-mechanism.md)). It is deliberate — it is how the e2e tier stands in
    for an Agent — and it adds no party: neither `jr2 send` nor the Console offers it, and a control token never opens
    it for a registration that is not its own.
  - An agent registration records its Sandbox **ambiently**: `agentRun` resolves the enclosing `workspace()` and records
    the same deterministic name the token was minted for (ADR-0016), so forgetting to pass it is unrepresentable (the
    pre-ambient version shipped exactly that footgun: `sandbox` omitted, every tool call 403'd — fail-closed but
    silent). A run-scoped token instead of a Sandbox-scoped one would be genuinely exploitable: derivable iids plus
    readable ticket ids would let one feature's coder inject a `review_verdict` into another feature's reviewer. That
    holds across Sandboxes, where another feature's Agents are in another pod. Within one Sandbox several Agents can
    share it ([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)); there the Sandbox scope is
    not enough, and ADR-0076 keeps the control credential where no Workspace code runs, so a coder's code cannot act as
    the reviewer beside it, except in a Sandbox with rootful Docker access, where Workspace code can be root in the
    guest and act as each Agent of the Sandbox
    ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)).
- **Reachability, narrowed to one caller.** The Orchestrator is always in-cluster (ADR-0019), so the route home is
  simply **Service DNS**, in the Custodian's configuration. The Harness is told the Custodian's URL
  (`JR2_CUSTODIAN_URL`) and nothing else: in each Harness pod, a Sandbox or the Instance Harness, a name of jr2's own
  that the Custodian's resolver answers (ADR-0084).
- **A Machine-answered tool result is the held answer, for every pick that runs work.** No def declares it: a pick whose
  target runs something inside the Agent's state is outstanding until the workflow is back at Rest, and the Harness
  polls its delivery inside the one tool call (ADR-0002, ADR-0024). The gates surface answers `{ ok: true }` for a send
  the run took and 409 for one it would not — external callers need no receipt. `deferred` is retired (ADR-0006). `poll`
  is still in the model and the surface listing still ships each def's `semantics`; registering a `poll` def **fails
  loudly as unimplemented** — a silent downgrade to `ack` would be a lying tool contract — and the Harness refuses a
  turn whose surface offers one.

## Considered options

- **Agent talks to the Orchestrator directly** (the original cut, plus a callback URL). Rejected: the credential lands
  in a container where the Agent has code execution, so the Agent can deliver `approve` to its own human-review Gate —
  it merges its own PR. The tool menu is advisory once you hold the key to the API.
- **A jr2-owned Adapter container that serves the Menu over MCP on loopback and holds the token.** It meets the claim,
  but a whole container, image and package exist to translate two HTTP calls into MCP and back. Model keys need a
  container the Agent executes nothing in anyway (ADR-0059); one container can hold every credential, and the
  translation then has no reason to live outside the Harness.
- **Translation inside the Harness, with the credential there too.** Rejected — same container, same code execution,
  same credential. The translation is inside the Harness; the credential is not.
- **The Orchestrator serves MCP, and the Custodian forwards it.** Rejected: it keeps the MCP transport and its session
  handling in the control plane and on both ends, to carry two plain HTTP calls.
- **A uniform `/registrations/:address` API** for every caller. Rejected: it dissolves the run-scoped, discoverable Gate
  resource ADR-0011 designed on purpose (a hooked Gate's handler matches its own `meta.pr`; `GET /runs/:id` lists open
  decisions) in exchange for aesthetic symmetry.

## Consequences

- **The token Secret goes with the Sandbox.** `kubeSandbox` writes it right after the CR, with the CR as its owner from
  birth, so Kubernetes reaps it with the Sandbox and no path leaks it (ADR-0001).
- **The control plane speaks no MCP.** The Orchestrator and the CLI carry no MCP dependency, and no MCP carries the
  Menu. The Harness and the Instance Effector speak MCP only as clients of an author's servers
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)).
- **One part holds the tokens of each Sandbox and every model key.** A fault in the Custodian's engine is a fault in the
  one part that holds them all, for each Sandbox of the Instance. ADR-0059 records the trade.
- **The `@kind` e2e tier owns the pod → Orchestrator leg** — the pod's Harness actually calls its tool through the
  Custodian, so a broken leg is a red test, and a Harness container that posts a pick straight to the Orchestrator with
  the Stand-in it holds is refused. The mechanics tier plays `/agents/:iid/*` from the host, which is honestly
  simulating the Harness's Menu, not an Agent.
- **Per-agent identity within one Sandbox is ADR-0076.** A Sandbox-scoped credential that an Agent's code could read
  would let one Agent in a shared Sandbox deliver a pick as another, and ADR-0075 makes a shared Sandbox normal. Only
  the Harness process holds the control credential, and each process it starts in `/work` runs confined; the Harness
  states each conversation's slot, and the Orchestrator checks it on the whole `/agents/:iid/*` set. The `@kind` tier
  gains the sibling cases: a coder's `bash` finds no control credential, and code it plants that the reviewer's own
  `bash` runs cannot deliver a pick as the reviewer.
- **The network is a second layer, not the control.** It bounds where a pod may talk; only the token bounds what it may
  _do_. The Fence bounds each Harness pod, a Sandbox or the Instance Harness (ADR-0084), and the Custodian's uplink
  accepts a dial toward a Harness pod from the Orchestrator only
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). The Orchestrator itself is left reachable on the
  cluster's network: a Harness pod reaches it only through the Custodian, which puts the token on what it forwards.
- **The Harness wire is authenticated in the other direction.** The Orchestrator bears a token derived for the placement
  on every Harness call, and the Harness holds only its digest (ADR-0058). Same signed-name idea, reversed caller.
- **Callers without kube credentials are ADR-0078's.** The Instance token rides kube RBAC for anyone with cluster creds;
  a Caller without them (`--url` mode, a browser, a Hook) holds a named token, a JWT or a Hook's signature.
