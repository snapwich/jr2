# An Effector holds an Effect's secrets and proves its key on its wire

An Effect that holds a secret cannot run where Workspace code runs: that code could read the secret, or spend it on
another host. A Held secret ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)) cannot do
it either, because Workspace code can spend it through the Custodian when its Workspace grants it. And the Orchestrator
holds no Effect secret in its process or its env: it runs every Machine's code, and a secret it held would be one fault
away from all of them. So jr2 runs such an Effect in the **Effector**, a container of a Custodian, outside every
Sandbox, where no Workspace code runs and the Orchestrator only asks.

One kind does not fit there. A `command` that names a secret runs a program of the author's against the Agent's files
(`npm run deploy`, `terraform apply`), which is Workspace code with a secret. It runs in a **Command pod**: a pod of its
own that holds the secrets of that one command, a clone of one commit, and nothing else.

## Decision

- **What an Effector is for.** It holds the secrets that the Orchestrator must not hold, and it makes every call that
  jr2 makes to the outside for a Machine or a Hook: every `http`, `mcp` and `push` Effect runs in an Effector
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)), and the
  Orchestrator's one call out of the Instance is the fetch of a JWT issuer's public keys (and of its discovery document,
  which names where the keys are), which spends no secret
  ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)). It serves two clients: a
  Machine's Effects, in both placements, and the Orchestrator's Hook door, in the Instance Effector only, which uses two
  operations: the `mac` check and one `http` call (below). It knows no Hook kind and no service. The reason above holds
  for both clients, and a Hook's secret adds one: it can forge a delivery that answers a Gate.
- **One static Go binary, `effector`, in a Kit image of its own.** A Go module, `packages/custodian/`, with the
  toolchain and the lint of `packages/operator/`: `make test` and `make lint`. It links the standard library and one
  module more, the protobuf runtime, for the guest protocol
  ([ADR-0088](0088-the-guest-protocol-is-defined-in-protobuf-and-each-end-refuses-what-it-does-not-know.md)). The image,
  `jr2-effector`, holds the binary and the programs that a push runs: `git`, `ssh`, `ssh-keygen`, `gpg` and `gpg-agent`,
  each at the version that the kit pins. It holds no `git-lfs`: the binary uploads the Git LFS objects of a push with
  its own client of the batch API (ADR-0067). So a push needs nothing of the Sandbox Image but the `git` of ADR-0037's
  floor, and `jr2 up` reads no image for a push form. The binary is configured by its env, which names where its own
  mounts hold things, and no Effect secret: `JR2_EFFECTOR_CONFIG`, `JR2_EFFECTOR_SECRETS`, `JR2_EFFECTOR_GIT`,
  `JR2_EFFECTOR_SCRATCH`, `JR2_CA_FILE` and `JR2_KEY_DIR`. Its env also gives `JR2_EFFECTOR_DRAIN_SECONDS`, `POD_NAME`,
  `POD_IP`, its placement (`JR2_PLACEMENT`), the Orchestrator's public key for it (`JR2_ORCHESTRATOR_KEY`) and, in a
  Sandbox's Custodian, the value by which it knows its guest agent (`JR2_GUEST_VALUE`, ADR-0084). Its ports are fixed:
  8082 gives its public key, 8444 takes the Orchestrator, 7444 takes the guest agents, and 8083 on loopback answers the
  probe.
- **Two placements, one binary.** The Instance Effector, in the Instance Custodian, runs `http` with no Worktree file,
  `mcp`
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)), and
  `dispatch` toward another Orchestrator ([ADR-0071](0071-a-run-starts-a-run-through-a-dispatch-effect.md)), the other
  Orchestrator's Caller token being an Effect secret that it holds. It also serves the Hook door (below). The Effector
  of a Sandbox's Custodian runs an `http` whose body is a Worktree file and `push`, and it drives each credentialed
  `command` of its Workspace in a Command pod (below). The Instance Effector refuses those three as a defect, and the
  Effector of a Sandbox's Custodian refuses a `dispatch` and an `mcp` Effect. Under Repo Slots each of the three needs a
  cut's settled row in the run's ledger, because a path alone does not name the target of a credential: the Orchestrator
  reads the row before it starts the Effect, and with no row it sends nothing and settles the kind's own outcome
  ([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)).
- **An Effector reads its Sandbox only as data.** It mounts nothing of the Sandbox. It asks the guest agent, on a
  connection that the guest agent opened to it and on which the Effector proved its key
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)), for the few things that a push, a file body and a
  credentialed command need: the value of one ref, a git bundle of a commit, the bytes of one file, and whether a
  Worktree holds an edit that is not committed. It writes nothing into the Sandbox: the bundle of the commits that a
  push published under other ids goes back through the Orchestrator and the Harness (ADR-0067). The guest agent is in
  the Sandbox, so each answer is the Sandbox's word. The Effector runs no program that an answer names, and git in the
  Effector never takes a config, a hook or an attribute from it: it imports a bundle into a new bare repository of its
  own scratch (ADR-0067).
- **Each call out is the Effector's own dial.** The Effector is on the cluster's network, outside the Fence, so no host
  of an Effect needs an entry on an Egress list ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)).
  Each connection that it opens goes through the dial guard (ADR-0059). The guard looks a name up as it is written, with
  no search list of the cluster, so an Effect that calls a Service of the cluster names it in full
  (`<service>.<namespace>.svc.<domain>`). A short name (`hooks`, `hooks.tools.svc`) gets no address there, and the
  Effect's outcome is `unreachable`. So `jr2 up` warns for each Effect url whose host is one label, or ends in `.svc`,
  and names the full form; it does not refuse, because it cannot know each name that the cluster's DNS answers. `git`
  and `ssh` do not dial for themselves: git connects through a connector that the Effector serves on the pod's loopback
  (`http.proxy`), and ssh through the Effector's own binary as its `ProxyCommand`, so the guard judges those dials too.
  That `ProxyCommand` has no option that exempts an address from the guard, so a process of the pod that runs the binary
  gains nothing by it. The LFS upload of a push is the Effector's own HTTP client, with the guard in its dial
  (ADR-0067). No proxy is read from the environment.
  - **The Instance's Repo cache is named exactly only for the fetch from the cache.** That fetch has a connector of its
    own, whose one host is the cache's, and the read of one LFS object there names the cache alone. A dial toward the
    remote (git's fetch and push, the LFS upload) gets no address for the cache's name. So a push url, an LFS href or a
    redirect on the cache's host does not reach the cache.
  - **The host of an ssh push url is checked before any ssh starts.** The Effector reads it as git reads it: after the
    percent-decode of an `ssh://` url, and as written in a scp-like url. git decodes a whole `ssh://` url before it cuts
    it at its first `/`, so an `ssh://` url whose user or host encodes a `/`, an `@`, a `:`, a `[` or a `]` is
    `rejected`; the Effector then splits the authority at its raw `@` and `:` before the decode, and the split is the
    one of git and ssh. A bracketed host is followed by nothing or by a port, else the push is `rejected`. The host must
    be a plain host name or an IP address with no zone, else the push is `rejected`: ssh puts that host into its
    `ProxyCommand`, which a shell reads.
- **The Instance Effector serves the Hook door with two operations, and the Orchestrator never holds a Hook's secret.**
  A Hook with a `mac` verifier
  ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)) names its secret as an
  Effect names one, and the secret is placed in the Instance Effector alone.
  - **The `mac` check.** The Orchestrator sends, on the Effector's wire (below), the bytes to check, the signature, the
    secret's name and the algorithm. The Hook's kind gives the bytes, and the door makes every check that needs no
    secret itself, so the Effector reads no header and no timestamp. The Effector computes an HMAC over the bytes with
    that secret, compares it with the signature in constant time, and answers only "match" or "no match". It returns no
    secret and no digest of one.
  - **One `http` call**: a Hook kind's follow-up, such as the reply to a Slack click, which the door posts to the
    click's `response_url` ([ADR-0011](0011-workflow-defined-events.md)). It is the `http` kind on the same wire, with
    no secret, to a host that the Hook's kind declares, which `jr2 up` writes into the Effector's config for each Hook
    of that kind, and it is sent once. It has no slot, no ledger row and no run.

  `jr2 up` converges the Instance Custodian when a Hook has a `mac` verifier or its kind declares a follow-up host, as
  it does when an Effect is placed there. The `token` and `ed25519` verifiers run in the Orchestrator: a digest and a
  public key cannot sign anything, so they need no Effector, but a follow-up of their kind goes through it. The check is
  `POST /mac`, beside the Effects' routes and never an Effect: it has no id, starts nothing and is answered at once, and
  a secret the Effector does not hold is a defect (400), as an Effect's is. The Effector of a Sandbox's Custodian does
  not serve the route.

- **A credentialed `command` runs in a Command pod.** Its program is the author's, and what that program runs is often
  the Agent's: a script of the repository, a tool's plugins, a `local-exec`. In the Effector it would run beside every
  Effect secret of the Workspace, the push keys, the signing keys and the Effector's own key. In the Sandbox, the Agent
  would read its secret. So it has a pod of its own, which holds only what that one command names:
  - **The Orchestrator asks, and the operator makes the pod.** The Orchestrator writes a Command object
    ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)),
    which names its Workspace object, the Effect by its slot in the Assembly, and a random value. The operator reads the
    rest from the converged ConfigMap, never from the object: the image, and the name of each secret that the command
    names. It makes one pod, one time. The image is the one that the Workspace states for its Command pods
    (`workspace(body, { effector: { image } })`, resolved as a Sandbox Image is,
    [ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)), or the Workspace's Sandbox
    Image. An image that a Workspace states for them needs what a Sandbox Image needs, `git` on the `PATH` first: the
    guest agent clones the Repo and takes the commit with the image's git. The pod's first process is the guest agent,
    which an init container copies in, as in a Sandbox. The pod runs on the RuntimeClass of its Workspace's Sandbox, on
    a node with the same Proofs ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)),
    with its Workspace's Size ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), with no
    Docker access, no User Container and no restart. When the cluster's record no longer names that RuntimeClass, the
    operator refuses the Command object.
  - **It is behind the Fence of its Workspace's Sandbox** (ADR-0084): it reaches that Sandbox's Custodian and nothing
    else, on the ports of `proxy` and the Effector's port for a guest agent, with the same Egress list. It cannot reach
    the Sandbox, and the Sandbox cannot reach it.
  - **It holds the secrets that its command names, and no other.** The operator mounts each one as a file,
    `/run/jr2/secrets/<name>`, from the Secret that holds it (below). No key of jr2's, no push credential and no other
    Effect secret is in the pod.
  - **The Effector drives it.** The Orchestrator sends the start to the Effector of the Workspace's Custodian, with the
    same random value. The guest agent of the Command pod connects to that Effector, as a Sandbox's guest agent does,
    and gives the value. So the Effector knows the pod of this command, and neither the Sandbox nor another Command pod
    can answer in its place, because neither has the value: the operator refuses a Command object whose value is the
    Workspace object's value or one that it derives from it for a Sandbox (ADR-0084). The Effector waits for that
    connection within the command's own timeout. A pod that does not start (an image that does not pull, a node with no
    room) is in the status of the Command object, where the Orchestrator reads it, stops the Effect, and settles it as a
    command that could not start (ADR-0067).
  - **The command runs against one commit, by its id.** The Effector reads the commit from the Sandbox's guest agent:
    the tip of the branch of the cut's row, or the commit that a `pin` names. The start of the command carries the url
    of the Repo Slot's Binding, from the Orchestrator and not from the Sandbox's git config, which is the Sandbox's
    word. The guest agent of the Command pod clones that url as a Sandbox's attach does, with the blob filter and no
    checkout ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)): the pod is behind the
    Fence of its Sandbox, so the clone goes to the pair's `proxy`, which sends it to the cache with the pair's
    capability, and the Effector holds no part of it. A clone that fails (the cache does not answer, or it refuses the
    Repo) settles the command as one that could not start, with git's last lines, the cache's reason among them. When
    the clone holds the commit, the Effector carries nothing. Else it carries a git bundle of the commit from the
    Sandbox's guest agent to the Command pod's, and does not parse it. The prerequisites of the bundle are the commits
    that the two repositories both hold, which the Effector finds in two directions: the newest remote tips of the pod's
    clone (at most 256) that the Sandbox holds, and the Sandbox's own remote tips that the pod's clone holds. The second
    direction is the usual one: the clone makes the cache ask the remote
    ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), so the cache is often
    ahead of the Sandbox on each branch. Each list is one pod's word that the other pod confirms, and an answer that
    names a commit that the Effector did not ask about is refused. Neither question makes git fetch an object, so
    nothing is written into the Sandbox. With no common commit (a Sandbox that never fetched, and a remote that was
    force-pushed since) the bundle is the whole history. The carry is a pipe: it reads a chunk from the Sandbox only
    when the Command pod took the last one, so it holds no whole bundle, and it counts the bytes against the bound of a
    Handoff, 1 GiB ([ADR-0080](0080-a-nested-workspace-takes-a-handoff-at-its-cut.md)). Past the bound it stops, and the
    command settles as one that could not start. The Command pod's guest agent takes the commit as a nested Workspace's
    cut takes a Handoff (ADR-0080), and for the same reason: git before about 2.46 runs no fsck on a fetch from a
    bundle. It refuses a bundle unless it has exactly one ref, at the commit. It unbundles into a git folder of its own,
    whose alternates are the clone's objects, and git refuses the bundle there when the clone lacks a prerequisite. The
    clone fetches that ref over `file://` with `fetch.fsckObjects=true`. So only the commit's closure enters the clone,
    and git checks each object. It does not check each link: the clone is partial, so a tree of the bundle can name a
    blob above the filter that neither the clone nor the bundle holds, and the Sandbox's git packs no blob that its own
    partial clone lacks. The checkout gets such a blob from the cache, as a Sandbox's checkout does. A commit's id is
    the hash of its content, so neither a bundle that the Sandbox made nor an object that the cache gives can put
    another tree under that id. No LFS filter runs, so each Git LFS file is its pointer
    ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)). The answer carries
    `dirty: true` when the Sandbox's guest agent says that the Worktree held an edit that is not committed. That is the
    Sandbox's word: it informs, and it decides nothing.
  - **The child's env is what the author named**: a secret's value or its file's path, plus `PATH`, `HOME` and `TMPDIR`,
    and nothing else. The Effector sends the argv and the names, never a value: the guest agent reads each value from
    its file, with one trailing newline taken off. `PATH` is the image's own, and `HOME` and `TMPDIR` are folders of the
    pod that are not the checkout.
  - **The output goes through the Effector, which scrubs it** (below). The Effector holds each secret that a command of
    its Workspace names, so that it can match it. The pod's own log holds nothing of the command.
  - **The pod ends with the command.** The Orchestrator deletes the Command object when it has read the outcome, and the
    operator deletes the pod. When the connection to the Effector ends, the guest agent of a Command pod kills the
    command: nothing runs there that the Effector cannot read. The pod has a deadline of its own, above the command's
    timeout, so it ends when no Orchestrator lives to delete it.

  Its claims are three: for a command whose argv runs no file of the commit, the Agent never reads or spends the secret;
  the program sees one commit and not the live Worktree; and the output is scrubbed. A command whose argv runs
  repository code (`npm publish` runs the package's scripts, `make release`, `./scripts/deploy.sh`) gives its secrets to
  that code, and the Agent writes the commit: the code can write a secret in a form that no scrub finds, and the tail
  gives it to the Machine, and so to each Agent that the Machine gives the output to. For such a command the author sets
  `tail: 0`: the Effector keeps no tail, and the output says how the command ended, with its exit code, and nothing of
  what it wrote. The default tail stays 4096 characters, because the tail is how an Agent reads why a command failed.
  Its program can still send the secret to each host that the Egress list permits (Consequences).

- **The wire.** `POST /effects/<id>` starts an Effect and answers at once (202, `state: running`). A second `POST` with
  the same id starts nothing and attaches (200). The answer to a `push` start names the commit it runs against
  (`pinned`), read before the answer, so the Orchestrator writes it to the ledger's intent row. `GET /effects/<id>`
  long-polls: it holds up to 25 s and answers `running`, or `settled` with the output. `DELETE /effects/<id>` stops a
  credentialed command whose state exited, or whose run was cancelled (ADR-0067): the Effector has the guest agent of
  the Command pod send SIGTERM to the command's process group, wait 5 s, and send SIGKILL. The outcome is `exited` with
  `signal`, the one the stop sent last, and `code` when the program caught SIGTERM and exited with one; an `exited` with
  neither is malformed. A command stopped before its program started (its pod had not connected, or its commit was being
  checked out) is `unknown`, with the reason that it did not run: nothing was signalled. It answers as a poll does, the
  outcome once settled, and that outcome counts as read. The route is the command's and a dispatch's wait's (ADR-0071):
  a DELETE of a dispatch ends its poll of the callee's door and never touches the run it started. A `push` and an `http`
  Effect are one request each and end on their own, so a DELETE on one answers 405 as an unknown method does. A DELETE
  of an Effect that the Effector does not hold answers 404 with `state: unknown`, as a poll does, and the Effector keeps
  the stop: a fast exit can send it while the command's start is still on the wire, and a command start with that id
  that arrives after it runs nothing — it attaches to the kept stop, settled `unknown` with the reason that it did not
  run; a `push` or an `http` start with that id drops the kept stop and runs, since the stop route is not theirs; a
  `dispatch` start with that id drops it and runs with no wait, since its stop is of the wait alone and the start may be
  the one the door takes. A `running` state names the run a dispatch started as soon as the door answers (`run`), so the
  Orchestrator's ledger names the callee while the wait runs. The Effector keeps such a stop for 10 minutes, far longer
  than a start is on the wire: the Orchestrator sends a start one time, and without an answer it settles the Effect
  `unknown` (ADR-0067). A malformed request starts nothing and gets 400 with the reason; a request that names a secret
  the Effector does not hold is malformed. `/healthz` is the readiness probe, on a listener of the container's loopback
  with no TLS, and says only whether the Effector takes new Effects; the probe is an exec probe, which asks it from
  inside the container, so it needs no rule of the Custodian's policy (ADR-0084). An Effector reads at most 4 MiB of a
  request, and it refuses a longer one. The Orchestrator never sends one: a start whose body is longer settles with
  nothing sent and no intent row, as its kind's own outcome (ADR-0067) — an `http` `refused`, a `push` `rejected` at
  stage `start`, a credentialed `command` `exited` 127 — because a body built from context or a pick's param can reach
  the bound.
- **The wire is mutual TLS, and no bearer.** It is the TLS of each wire between the Orchestrator and a Custodian
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)): on each connection the Orchestrator proves its key of
  the placement, and the Effector proves its own. The Effector ends a handshake that does not prove the Orchestrator's
  key, before it reads a request. So a refused caller learns nothing, not even whether an Effect exists. Who is on the
  cluster's network reads no request and no answer, and can forge neither. Who can take the Custodian's address can make
  the call fail, which is output. No bytes of one connection are good on another, so no other party can send a start
  again, also after the Effector's process restarted. That an Effect starts at most one time is the ledger's rule
  (ADR-0067), not the wire's.
- **Hand-written types, and golden fixtures.** There is no code generator. The types are Go structs in
  `packages/custodian/internal/wire` and zod schemas in `@jr2/orchestrator`, the one definition each TypeScript type is
  inferred from. Go decodes with unknown fields disallowed. The golden fixtures in `packages/custodian/testdata/wire/`
  keep the two equal: one JSON file per request shape (`request.*`), per answer and outcome (`response.*`), per shape
  its decoder must refuse (`reject.*`), and the `mac` check's request, answers and refusals (`mac.*`). Go decodes each
  request and encodes each response; the TypeScript tests read the same files by a relative path, encode the requests
  and decode the responses.
- **The Orchestrator's side.** `@jr2/orchestrator` speaks the wire through an injected transport (the unit tests' seam,
  [ADR-0010](0010-bdd-acceptance-tests.md)). It derives its key for the placement and stores none (ADR-0058). It reads
  the address and the public key of a Sandbox's Effector from the status of the Workspace object (ADR-0001), and those
  of the Instance Effector from its config. A placement has one Effector. A peer that does not prove the Effector's key
  is not the Effector, and nothing that it sends is an outcome. To a start it is an answer lost and to a poll an
  Effector gone: the Orchestrator asks again. When that connection is refused too, the Effect settles `unknown`, with
  that reason, and is not sent again, `idempotent` or not: no retry changes the key that the peer is checked with. So
  another process on the Effector's address makes the call fail and never holds the run in its state. An answer of the
  Effector that is not the wire's shape is a jr2 defect: the Effect errors.
- **An Effector that stops, and one that started again.** A poll to an Effector that does not hold the Effect, because
  its process started again, gets 404 with `state: unknown`, and ADR-0067's ledger rule decides what follows. An
  Effector that gets SIGTERM refuses a new Effect (503, `error: stopping`, which starts nothing), finishes the Effects
  in flight, and stays until each outcome was read or `JR2_EFFECTOR_DRAIN_SECONDS` is spent. A start that gets
  `stopping` was not sent: the Orchestrator sends it again until an Effector takes it or the Effect's timeout has
  passed. An outcome nobody reads is dropped 10 minutes after it settled: the Orchestrator stops polling an Effect whose
  state exited.
- **Scrubbing, last, before the answer leaves.** Every string that leaves goes through it: an http body, its headers'
  values and names (a name reaches the Effector case-folded, so it is matched with case folded), a command's output,
  error text — and then the whole encoded answer. It matches every secret the Effector holds, not only the ones the
  current Effect names — the pair's capability at the Instance's Repo cache, as `[secret:cache-capability]`
  ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)), and its own private key, as
  `[secret:effector-key]` — in three kinds of form: the exact value; its usual encodings (base64 in both alphabets,
  padded and not, alone or inside a longer encoded string — a server that base64-encodes a dump of the request's headers
  puts the value at any byte offset, so the characters that hold only the value's own bits are a form at each of the
  three offsets; percent-encoding; JSON-escaping); and what the Effector built from it for this Effect (the
  `Authorization` value it sent, `base64(user:password)`, a definition header it filled from the secret, the url with
  the secret in its path, and that url as the server sees it, its path and query), each with the same encodings. An
  encoding has more than one spelling, and a server echoes in its own encoder's, so each common spelling is a form:
  percent-encoding that leaves only the unreserved characters, or also `/` (Python's `quote`), or `!'()*`
  (`encodeURIComponent`), or the reserved ones (`encodeURI`), or a path's characters, a form's `+` for a space, Go's
  query and path escapes, each in upper and lower hex; JSON with or without `\/`, with or without `<`, `>`, `&` as `<`,
  `>`, `&`, with or without every non-ASCII character as `\uXXXX`, `\b` and `\f` or their `\u` forms, U+2028 and U+2029
  as ` ` and ` ` or as they are, and `\u` hex in either case. A match becomes `[secret:<name>]`. A body is scrubbed as
  it streams, across chunk borders, with a window one byte shorter than the longest form — and before it is bounded: a
  secret that straddles the cut to the tail was replaced whole before the cut. The Effector refuses to start with a
  secret shorter than 8 characters, and names it: a shorter one would match ordinary text. `jr2 up` refuses a short one
  earlier, a literal and a value in the user's own Secret alike (see the secrets list below); the Effector's refusal is
  for a Secret edited after the converge.
- **An Effector holds each Effect secret as its value, in a file of its own mount**, `/run/jr2/secrets/<name>` (the name
  a composer binds to an Open secret, too), read once at start. One trailing `\n` or `\r\n` is taken off, as `proxy`
  does. It holds no Stand-in: it is outside the Sandbox, no Workspace code runs in it, and it dials each host itself, so
  a value there is where no Agent can take or spend it. A push credential's files (`password`, `identity`,
  `sign.identity`, `sign.private.asc`) are held and scrubbed like every Effect secret. A value that changes after the
  start reaches the Instance Effector when its pod rolls (the digest below), and the Effector of a Sandbox's Custodian
  with the next Workspace: a live one keeps what it read.
- **The `http` kind.** The request is built in the Effector from the definition's parts: the method (GET, HEAD, POST,
  PUT, PATCH, DELETE, OPTIONS); a url, as `text` parts where a secret is a part and never a value on the wire, a secret
  in it percent-encoded as a path segment — so a secret sits only in the url's path, after the host: one after a `?` or
  a `#` is refused by `http()` when the Machine loads, and by the Effector, because a query would read the path's
  encoding as a different value; `path` segments, each percent-encoded and appended after the definition's path, whose
  one trailing `/` is the joint — with no segment the definition's url is sent as it is written; the definition's
  headers (one that frames or routes the request is refused: `host`, `content-length`, `transfer-encoding`,
  `connection`, `upgrade`, `te`, `trailer`, `keep-alive`, and every `proxy-*`; `http()` refuses it when the Machine
  loads, and the start's zod shape and the Effector refuse it on the wire, with one reject fixture per name); auth —
  `bearer` (`Bearer <value>`), `basic` (`Basic base64(user:password)`), or `text` (the whole header) — from the secret
  files; a JSON or text body, or a Worktree file, which the Effector reads through the guest agent (ADR-0067); a
  timeout. Outcomes:
  - `response`: the status, every header, the content type, the size, and the body when it is text (a `text/*` type,
    JSON, XML, a form, JavaScript; with no type, what its first bytes sniff as), bounded to a byte limit and marked
    `truncated` past it. A body that is not text is never returned: its size and type are.
  - `unreachable`: nothing was sent — the name did not resolve, the dial guard refused the address, the connection or
    TLS failed.
  - `refused`: the Effector refused it and sent nothing — a path segment that is `.`, `..` or empty (an Agent's param
    can cause it, so it is output, not a fault), or a host and secrets that no Effect or Hook placed there names. The
    Orchestrator settles an `http` start longer than 4 MiB `refused` the same way, before it sends anything, and a file
    body with no cut's row (ADR-0075); a `push` and a `command` have no `refused`.
  - `unknown`: the connection was made and no answer came (the timeout, a reset): the host may have acted.

  Each outcome other than `response` carries a `reason` in words. A pick that runs an `http` Effect is answered, by
  default, with that output whole, as the kit renders an Effect's output
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md)): the Agent reads
  ``Its answer: the output of `<slot>`: <the output's JSON>.``, already scrubbed. An `answer` action shapes it instead
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)).

- **The `mcp` kind.** The Effector holds a small MCP client of its own: Go, the standard library only, Streamable HTTP,
  protocol `2025-11-25`
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)). Each
  Effect is one session: the handshake, one request (`tools/call`, `resources/read` or `prompts/get`), and a DELETE of
  the session, so the Effector keeps no session between Effects. The start names the server and nothing else of it: the
  server's url, the name of its secret and its `timeout` are in the Effector's config, which `jr2 up` writes from the
  `mcp` block, and the secret goes as `Authorization: Bearer <value>`. The client declares no capability, so a server
  that asks for input gets none: the Effect settles `input-required`. An answer is read as JSON, or as an event stream
  until the message that answers the request. A result's `text` and its `structured` are each bounded to the start's
  `maxBody`, 64 KiB by default as for an `http` body; past it the Effector cuts the text (a `structured` past the bound
  is dropped, not cut into JSON that does not parse) and sets `truncated`. Every string of the output is scrubbed, as an
  `http` body is. A redirect is not followed. The outcomes and their meaning are ADR-0067's.
- **The host is fixed, in the Effector.** The Effector's config is its placement's part of the converged ConfigMap
  (ADR-0059), which `jr2 up` writes from the Effects' plain data: names, never a value. It lists each scheme, host and
  port that an Effect placed there names, with the secrets that Effect names — the host its definition fixes, the host
  of an `mcp` Effect's server url in `jr2.config.ts`, or for a url the package left Open, the one the composer's
  `customize()` bound ([ADR-0054](0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md)); `jr2 up`
  refuses a Machine whose Open url nothing bound, so no entry is ever a guess. Each Hook adds the hosts that its kind
  declares for a follow-up (the `slack` kind: `https://hooks.slack.com`), with no secret (above). The Orchestrator names
  an Effect by its slot and gives its input. A request to another target, or with another secret, is `refused`. A
  redirect is the response and is never followed: it would send the request, and its `Authorization`, to a host the
  definition did not fix. The trust is the roots and the instance's `caBundle`
  ([ADR-0020](0020-private-ca-trust-is-a-named-concept.md)), and never a CA of jr2's: an Effector's calls do not pass
  `proxy`.
- **One list of secrets; placement is read, never declared, and naming is placement on both sides.** The top-level
  `secrets` list holds each secret; its entry is ADR-0059's
  (`{ name, value | valueFrom.secretKeyRef, hosts?, headers?, paths? }`). A container gets the secrets that something
  names for it: the `proxy` of a Workspace's Custodian gets the Held secrets that its `workspace()` lists under
  `secrets: [...]`, the model keys that its Agents' providers read and the secrets of the MCP servers that its Agents
  name; the `proxy` of the Instance Custodian gets the model keys and the MCP server secrets of its `"none"` Agents
  only; an Effector gets what its Effects name with `secret("name")` (an `http` Effect and an `mcp` Effect, which names
  its server's secret through the server: the Instance Effector; an `http` whose body is a Worktree file and a
  credentialed command: the Effector of the Custodian of the Workspace whose body invokes it); and a Command pod gets
  what its one command names. The name a composer binds to an Effect's `secret(open)` with `customize()` (ADR-0054) is
  placed the same way, once bound — `jr2 up` refuses an Open secret nothing bound. A Hook with a `mac` verifier places
  its secret in the Instance Effector the same way. `hosts`, `headers` and `paths` are a Held secret's binding, never
  its placement (ADR-0059). One derivation (`secretPlacementsOf`) places both kinds, and the converged ConfigMap and
  each Secret of values come from it. Both is both, and `jr2 up` reports it per placement. An entry nothing names goes
  nowhere, and `jr2 up` warns: `secrets[i] (<name>) is named by nothing; goes nowhere`. There is no `placement:` key:
  naming is the placement. `jr2 up` prints one line per secret with its placements, and one per placement with what it
  holds (`Workspace of workflow "coding": Custodian holds ANTHROPIC_API_KEY (provider), JIRA_TOKEN`,
  `the Instance Effector: holds jira`,
  `Workspace of workflow "coding": the Workspace's Effector holds aws; a Command pod runs each credentialed command, on the Sandbox Image; pushes Repo Slot "app" with git.credentials "*"`
  — for a slot the run or a `customize()` binds, `with the git.credentials entry its url matches at provision`). Right
  after the walk, before anything is built or applied, it refuses an Effect of any kind or a `workspace()` that names a
  secret the list does not hold (with the line to add) and a literal Effect secret shorter than 8 characters, saying
  why. A `valueFrom` names a key of the user's Secret, which `jr2 up` checks once it reaches the cluster: the key
  exists, and its value is 8 characters or more, measured as the Effector reads the file (bytes, one trailing newline
  off). `jr2 up` keeps that length and a keyed digest of the value, never the value, and refuses a short one with the
  same line. The Effector refuses to start with an empty or short value, for a Secret edited after the converge. A
  secret reaches only the containers where something names it: a literal is written into the placement's own Secret, and
  a `valueFrom` is projected from the user's Secret by reference, never copied. `git.credentials` stays its own list: a
  match keyed by url prefix, not a named value.
- **The objects.** `jr2 up` writes each Secret, and the Orchestrator writes none (ADR-0001).
  - `jr2-effector-<key>`, for each Workspace key (ADR-0059) with an Effect that names a secret, and
    `jr2-effector-instance`: the Secret of the literal Effect secrets placed there. It is labelled with its key, and
    `jr2 up` deletes one that no kept Assembly names. The operator mounts it into the Effector of that Workspace's
    Custodian, with each `valueFrom` key of the user's own Secret by reference, as files of mode 0400 under
    `/run/jr2/secrets`. Into a Command pod it mounts only the keys that the command names, in the same way.
  - The push Secret of each `git.credentials` entry (ADR-0051). The operator matches each Repo that the Workspace object
    binds to its entry and mounts that entry's Secret into the Effector at `@git/<name>/` under `JR2_EFFECTOR_GIT`:
    `entry.json`, what the entry is; `identity` and `known_hosts` for an ssh key; `password` for a token;
    `sign.identity` or `sign.private.asc` for the signing key. `@` is no character of a secret's name, so no secret's
    file can take that folder.
  - The Effector's private key. The Effector of a Sandbox's Custodian makes it at its first start, in a memory volume
    that only it mounts; for the Instance Effector, `jr2 up` makes it and writes it into `jr2-effector-instance`
    (ADR-0058).
  - The Instance Custodian is one pod of one replica ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)).
    Its template carries `jr2.dev/effector-digest`, an HMAC over every secret input of its Effector keyed with the
    signing key, so an edit rolls it at the next `jr2 up`: a literal's value, a `valueFrom`'s reference, and the digest
    of the value in the user's Secret that `jr2 up` took when it measured the value. Its grace is at least the longest
    timeout among the Effects placed there plus 30 s for the outcome to be read, and the Effector's drain ends 5 s
    before it.

  Neither tier of the user's env (`harness.env` and `harness.envFrom`, `sandbox.env` and `sandbox.envFrom`) may name one
  of these Secrets (ADR-0059's R13).

- **The log is a contract.** The Effector writes one `jr2.effector` line per decision on its stdout, in the log form of
  [ADR-0087](0087-jr2-tells-what-it-does.md): `action=` first, then `key=value` pairs, and no date. The form is the
  promise, and these lines are examples whose keys can grow:
  `action=ready placement=… replica=… secrets=<names> targets=N` (a long list of names goes on in `secrets2=` and on),
  `action=start effect=… effect_kind=… method=… host=…` (a push and a command log `host=-`; `kind=` is the head of a
  line in the form, so the Effect's kind is `effect_kind=`), `action=settle effect=… outcome=…` (and `status=…` for an
  http response), `action=stop effect=…`, `action=stop-kept effect=…` (a stop of an Effect that the Effector did not
  hold, kept), `action=drop effect=… reason=unread`, `action=drain`, `action=drain-ended waiting=N`,
  `action=mac secret=… alg=… match=…`, and `action=exit error=…` for a start that cannot serve. Its listener for guest
  agents (ADR-0084) writes `action=refuse listener=guest-agent reason=… msg=…` for each connection that it refuses, with
  the words of the Harness's listener for its guest agent, and `action=replace listener=guest-agent msg=…` when a new
  connection of a guest agent replaces the live one. It writes
  `action=channel-broken listener=guest-agent reason=frame error=… msg=…` when a wrong frame ends a connection
  ([ADR-0088](0088-the-guest-protocol-is-defined-in-protobuf-and-each-end-refuses-what-it-does-not-know.md)). Never a
  value, a path, a query, a header or a body.

## Considered options

- **An image that each command states (`command(argv, { image })`).** Rejected: one image for the Command pods of a
  Workspace is simpler to state, to build and to mirror, and a command that needs a tool gets it in that image.
- **Run a credentialed command in the Effector, with its child confined by Landlock.** Rejected: the program is
  Workspace code, and it runs with the Effector's uid beside each other secret, the push keys and the Effector's key.
  One mechanism of one kernel keeps it from those files, and Landlock governs files and not `connect()`, so three more
  rules must keep one child from another: a keeper process for each command, a lock between a command and a GPG-signed
  push, and a temporary folder for each child. A Command pod holds nothing that its command does not name, so it needs
  none of them.
- **A pod of the author's image for the Effector**, so that a push runs the author's `git`, `ssh` and `gpg`. Rejected:
  `jr2 up` then reads each image for the programs of each push form and for a passwd entry of its user, and the push
  depends on the versions that the image holds. The programs of a push are jr2's concern, so jr2's image holds them.
- **A Stand-in in the Effector, with the value in `proxy`.** Rejected: a Stand-in keeps a value out of a place where
  Workspace code runs, and none runs in the Effector. It also cannot serve a signing key or an ssh key, so the Effector
  would hold values in any case.
- **Stage the pinned commit of a command in the Repo cache.** Rejected: the cache would take writes from each Custodian
  and keep a ref for each command until something deletes it. The Effector has a connection to both guest agents, and
  the commit's id proves the content.
- **An Egress list of its own for a Command pod, on a port of `proxy` for Command pods alone.** Not built. Each
  permitted name resolves to the Custodian's one address, and a client dials the port of its protocol, so one port
  cannot carry a second list: the pod would need proxy variables, which not every tool reads, or a forwarder in the pod.
  So a host that a command needs is on its Workspace's Egress list, where the Agent reaches it with no credential.
- **A code generator for the wire types.** Rejected for now: the wire is small. Later, zod 4 emits JSON Schema and Go
  types can be generated from it; the fixtures stay either way. Not protobuf, which defines the guest protocol
  (ADR-0088): what this wire carries is the author's JSON, and it has few bytes that are not text.
- **Follow redirects.** Rejected: the host is the definition's, and a redirect names another.
- **`git-lfs` in the Effector for the upload of a push, with its dials through the connector.** Rejected: git-lfs does
  not send a loopback address through a proxy, so an LFS server could name a listener of the pod as an href, and git-lfs
  dialed it directly, past the connector and the dial guard (measured with git-lfs 3.4.1). It also kept its output in a
  buffer with no bound. The Effector's own client puts the guard in each dial and bounds each answer that it reads.
- **A pod of its own for the Instance Effector, which rolls with a second pod beside the first.** Rejected: it adds a
  pod, a key pair and a policy for a rollout with no wait. The Instance Custodian is one pod, so during its rollout a
  start waits for the new Effector, within the Effect's timeout.
- **Check a Hook's `mac` in the Orchestrator.** Rejected: the Orchestrator runs every Machine's code, and an HMAC secret
  in its process can sign a forged delivery. The check costs one call on the Effector's wire for each delivery.
- **A verifier container of its own** for the Hook door. Rejected: it would be the same binary, with the same secret
  mount and the same wire, so it adds a container and a key pair and closes nothing.
- **A `placement:` key on a secret.** Rejected: naming a secret in an Effect is what places it, and a key would be a
  second statement that can disagree with the first.

## Consequences

- **Not a goal of scrubbing:** a transformed secret (a hash, a truncation, an encoding not listed above), a partial
  echo, a side channel. The claim is that an Effector does not return a secret it holds, in the forms it sent or in
  common encodings.
- **What the program of a credentialed command can still do.** It reads the secrets that the command names — the author
  put them there, and a file of the commit that the argv runs reads them too, and with a tail can give them to the
  Agent, transformed — and it reaches each host that its Workspace's Egress list permits, so it can send a secret there.
  It can spend each Held secret that the Workspace grants, as the Sandbox can. It cannot read another secret, a key of
  jr2's or the live Worktree, it cannot reach the Sandbox, and it cannot outlive its pod. With `pin`, the commit is one
  that a Gate approved.
- **git in the Effector reads bytes that the Sandbox made, beside the push and signing keys.** A push imports a bundle
  from the Sandbox's guest agent, and nothing confines that git but its container. jr2 limits what it reads: a new bare
  repository on a scratch volume of 10Gi (an emptyDir whose `sizeLimit` holds the largest Repo of the cache, 5 GiB, and
  the largest bundle of a push, 1 GiB, with its index;
  [ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), a bound on the bytes of the bundle, a
  check of each object (`fsckObjects`), no hook, no checkout, and no transport but the push itself (ADR-0067). A fault
  of git's parser that those do not stop is a fault in the container that holds the keys of that Workspace's pushes. A
  credentialed command does not add to it: the Effector does not parse the bundle that it carries.
- **A field added to the wire skews with a live Custodian.** Go decodes with unknown fields disallowed, and a live
  Custodian keeps the image that it started with. So after a `jr2 up` that adds a request field, the Orchestrator sends
  that field to an Effector that started before it, and that Effector refuses the request until its Workspace ends. jr2
  accepts this and has no wire versioning: the refusal is a failed Effect, never a wrong push.
- An `unknown` outcome is the Machine's to route. jr2 sends an `http` call again only when the author marked it
  `idempotent` ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)).
- The Effector's Go tests run the wire, the scrubber, the dial guard and the connector with real processes: a connection
  that proves no key, or the key of another placement, starts nothing; a DELETE stops a command, `exited` with SIGTERM,
  a program that catches SIGTERM gives its code beside the signal, and one that ignores it is killed past the grace; a
  DELETE on a push or an `http` path answers 405; a command start that arrives after a DELETE of its id runs nothing,
  while a push or an `http` start does; and `git`, `ssh` and the LFS upload reach no address that the guard refuses.
- The `@kind` tier carries the proofs a unit test cannot: an echo server in the seed namespace answers each header and
  the url in every encoding, and the run's snapshot, its feed and the answer the model reads must hold no form of the
  value — the step decodes every base64 and percent-encoded run it reads, so a leak of what the Effector built
  (`Bearer <value>`, a Basic pair, the url, a header) cannot pass as clean; an Orchestrator restart during a call, and a
  rollout of the Instance Custodian during a call, must give one send; a credentialed command reads its secret from env
  and from its file, scrubbed, says `dirty` over an uncommitted edit, and sees the pinned commit and not a later edit;
  its pod holds no other secret and is gone after the outcome; and no connection from the Sandbox reaches the Command
  pod.
