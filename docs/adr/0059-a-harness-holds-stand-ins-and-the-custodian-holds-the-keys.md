# A Harness holds stand-ins; the Custodian holds the keys

A model API key that is where Workspace code runs can be read there and sent out: Working tools give an Agent code
execution, and each program that they start can read what its container holds. A key in the Harness is not safe either.
The Harness is outside every Sandbox
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)), but it holds the engine and
the engine's dependencies, and it reads what a model and a Sandbox send to it. Dropping pi's catalog was not an option:
the user's real setup is Bedrock through a LiteLLM gateway, with a fixed `ANTHROPIC_API_KEY` and `anthropic/…` models,
and the catalog holds the limits, costs and thinking levels of those models.

So one small container of each Custodian, `proxy`, holds each credential that an Agent's work uses. The Harness and the
Sandbox hold Stand-ins.

## Decision

- **A Held secret is a credential that the work uses and that only `proxy` holds.** The Harness, and a Sandbox for a
  secret that its Workspace grants, hold its **Stand-in**: `jr2-held-<NAME>`. It means something only to `proxy`, and
  only toward a host that the secret is bound to. It is a valid header and env value, and it never contains `sk-ant-oat`
  (pi reads such a key as an Anthropic OAuth token). The word is not "placeholder", because that is the word of an Open
  part.
- **A Stand-in is not a secret. The listener decides who can spend a Held secret.** `proxy` has two kinds of listener,
  and each one swaps only the Stand-ins of its own callers:
  - The ports that the Sandbox and the Command pods of its Workspace reach
    ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)) swap the Stand-ins of the secrets that the
    `workspace()`'s `secrets` list grants, and no other. A model key's Stand-in that arrives there is not swapped,
    unless the author grants that key.
  - A listener on the pod's loopback serves the Harness alone (below). It swaps the Stand-ins of the model keys and of
    the MCP servers' secrets of the Agents whose Turns run in that Harness. It also tells the Harness what the
    Instance's cache said of each fetch of a Repo
    ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), and gives the Harness
    the counts of its refusals since it started (`GET /_jr2/refusals`, [ADR-0087](0087-jr2-tells-what-it-does.md)).

  So Workspace code that knows the Stand-in of a model key gains nothing by it. A call that code in `/work` makes to a
  model is then outside each Turn's Settlement and the Usage that the run's record holds
  ([ADR-0087](0087-jr2-tells-what-it-does.md)) only when the author grants the key on purpose.

- **`proxy` is jr2's own program, and it is small.** It is one static Go program on Go's standard library (`net/http`,
  `crypto/tls`), with no other dependency, no shell, and no git. No Workspace code runs in it, and it is the one
  container of a Custodian that reads a Sandbox's traffic, so it holds no key of the Custodian's wires
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)) and no Effect secret. It reads its rules, the names,
  bindings, headers and paths, and never a value, from the converged ConfigMap of its Assembly
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)), by
  its Workspace's key (see "Objects"). It reads each value as a file of a Secret that its container alone mounts: a
  literal value from `jr2-held-secrets-<key>`, and a `secretKeyRef` value from the user's own Secret, which `jr2 up`
  never copies. It takes off one trailing `\n` or `\r\n`, and refuses a value that is missing, empty, or has a byte
  outside `0x20`–`0x7E`, with a line that names the secret.
- **A changed value reaches a live Custodian with no restart.** `proxy` reads a value again when its file changes, which
  the kubelet brings in about a minute. While a value is bad, `proxy` refuses each request that needs that secret, with
  the line above: it never spends the old value. A Sandbox's rules do not change while it lives: they are the rules of
  the Assembly that its run holds (ADR-0084).
- **The Harness reaches a model and an MCP server through `proxy`, on the pod's loopback.** The Harness makes two kinds
  of call to the outside: an Agent's model call, and a call to a remote MCP server that an Agent names
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)). It
  sends each one over plain HTTP to a loopback listener of `proxy`, and names its target by the id that the converged
  facts give that provider or that server. `proxy` knows the URL of each id, so the Harness cannot name a host. `proxy`
  swaps the Stand-in, removes each other credential header, and makes the call over TLS (or over plain HTTP, to a
  provider that the config states so and that has no key). The Harness gives a model key's Stand-in to the engine
  in-process, and `resolveModel` gives the engine a model whose `baseUrl` is that listener. Only the containers of the
  Custodian reach its loopback, and each is jr2's own, so this wire has no TLS and the Harness trusts no CA of jr2's.
  The Harness makes no other call to the outside.
- **The Harness speaks to the Orchestrator itself.** No MCP carries the Menu. For each Submission, `menu.ts` reads the
  Menu and delivers a pick, with a call to the Orchestrator on a connection where it proved its key (ADR-0058):

  ```
  GET  /agents/<iid>/surface          the Menu
  POST /agents/<iid>/events           a pick
  GET  /agents/<iid>/deliveries/<id>  an outstanding pick's answer (ADR-0024)
  POST /agents/<iid>/notices          a step boundary's notices heard (ADR-0062)
  POST /agents/<iid>/conversation     a batch of the conversation's entries (ADR-0023)
  ```

  `menu-tools.ts` gives the engine each accepted event as a tool. The tool names stay `mcp__jr2__<event>`, because
  shipped instructions and the printer depend on them; the name is not a transport. A turn that is over is never
  prompted ([ADR-0026](0026-a-turn-that-is-over-is-never-prompted.md)), a receipt is prose
  ([ADR-0024](0024-an-agents-turn-ends-with-the-state-that-asked-for-it.md),
  [ADR-0029](0029-a-menu-is-fixed-for-a-conversation-and-a-turn-is-told-its-allowed-picks.md)), the surface read retries
  on the ladder with the `jr2.routability` line
  ([ADR-0042](0042-ready-is-not-routable-an-admission-retries-its-connection.md)), and a `poll` event refuses the turn.
  The event's own JSON Schema is the tool's parameters, so the model sees the contract that the Orchestrator validates
  against. A read, an acknowledgment of notices, which marks them heard however often it lands, and a batch of the
  conversation's entries, whose `seq`s make a second send add nothing, are sent again on any reset; a pick only on a
  failure before the request was sent, so one that the Orchestrator may have read is not sent twice. A poll holds up to
  about 25 s, so an outstanding pick never rides one long request ([ADR-0002](0002-duplex-streaming-actor.md)). Nothing
  is judged in the Custodian: the Orchestrator judges the placement of the Harness's key, the live registration, and the
  event's name and payload ([ADR-0013](0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md)).

- **A guest harness calls its model at `model.jr2.internal`, with a token of one Turn**
  ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)). A
  guest harness is in the Sandbox, so it cannot use the loopback listener. For each Turn of a guest harness, the Harness
  makes a random token. It gives the token to `proxy` on the loopback (`POST /_jr2/guest-turns`), with the target of the
  Turn's provider, the Stand-in of its key and the ids of the models that the Turn admits, and to the guest harness in
  the settings that it starts it with. It withdraws the token when the Turn ends (`DELETE /_jr2/guest-turns/<id>`), and
  gets the usage in the answer. `proxy` then refuses the token: a request that waits gets 401, and a request in flight
  is cancelled. When the Harness starts, before it admits a Turn, it withdraws each token that is live
  (`DELETE /_jr2/guest-turns`), so that no token of a Turn that a restart of the Harness cut stays live. That answer
  gives the usage of each Turn that it withdrew, by its id, and the Harness writes each to its log: the Harness that ran
  those Turns is gone, so no Settlement carries them. The resolver answers the name, and it is an Intercepted host
  (ADR-0084), only when an Agent of the Instance has a guest harness: `jr2 up` then sets `guestModel` in the config of
  `proxy`. Otherwise the name is unknown, as any other name that is not on the Egress list. There `proxy` serves only
  the routes that the guest harness's model calls need (for Claude Code, `POST /v1/messages` and
  `POST /v1/messages/count_tokens`), and only with a live token. It reads the `model` of each request and refuses an id
  that the Turn does not admit, with a 403 that names the ids that it admits. It also refuses, with a 403 that names
  what it refuses, a request that asks the model's servers to reach the network, to read a stored object, to run code,
  or to run or bill what the Turn does not admit:
  - a server tool whose type starts with `web_search`, `web_fetch`, `mcp_toolset`, `code_execution` or `advisor`, and an
    `mcp_servers` list. `tool_search_tool_*` passes: it reaches no network and runs no code of the caller;
  - a content block, at any depth of `messages` and `system` (in a `tool_result`'s `content` too), whose `source` is an
    object of type `url` (the model's servers fetch the URL) or `file` (it reads a file that the provider stores for
    each holder of the key's API workspace), and a `container_upload` block. A `source` that is a string (a
    `search_result`'s) passes. A `tool_use` block's `input` is the model's own JSON, and is not read as blocks;
  - the top-level `fallbacks` (it runs another model), `container` (a container on the provider's servers) and a `speed`
    other than `"standard"` (`"fast"` is billed at a premium rate that the count does not price; jr2 has no Dial for
    it).

  Workspace code that holds the token could otherwise reach past the Fence through those servers: a URL that the
  provider fetches carries bytes of the Workspace out, and its answer carries the web in. Code execution also runs
  outside the Sandbox, and the provider bills its container time, which the token count does not show. `proxy` refuses
  these by name, not each key, type or beta that it does not know: a new key or tool type of a guest harness must not
  stop each Turn, so the list must follow each new server feature of the API. A beta header alone turns on nothing
  without its field of the body, so the betas, the other headers and the query of a request pass, and the body is the
  place to judge. As a second layer, the operator can turn off **Allow images and PDFs by URL**, web search, web fetch
  and the MCP connector for the organization of the key, on the Capabilities page of the provider's Console. The judge
  reads the body once, as tokens, and keeps only what it judges: a top-level key that is there twice, and a judged key
  of a tool, a block or a source that is there twice, get a 400, so that `proxy` and the provider cannot read two values
  of one key. A body of more than 64 top-level keys, a `tools` of more than 4,096 entries and values that nest deeper
  than 1,000 levels get a 400 too, so that the work of a judge has a bound. A body is at most 32 MiB. The bodies that
  `proxy` holds at one time, of all tokens together, are at most 128 MiB (four of the largest), and a request whose body
  does not fit waits in order: the container of `proxy` has a memory limit of 1Gi, and a Sandbox has a token for each
  Agent that works in it. It runs at most 4 requests of one token at a time, and up to 16 more wait. It refuses a
  request beyond those with a 429. The subagents of one model answer run at the same time, so one request at a time
  would make them wait in turn. The call goes to the target that the Harness registered, never to a host that the
  request names, and `proxy` puts the model key on the call with the swap of that target. It counts the usage of each
  answer of `/v1/messages`, by model, when it reads the answer from the upstream. When an answer's usage has
  `iterations` (the inferences of an advisor, a fallback or a compaction), `proxy` counts each entry, by the model that
  it names: the top-level fields then describe one inference alone. It writes the count of each answer to its log as it
  counts it (`action=guest-usage`), because the count of a Turn is in its memory until the withdraw, and a restart of
  `proxy` loses it; the Settlement of such a Turn says that its Usage is not known. It reads at the upstream's pace and
  not at the client's, and gives the bytes to the client through a buffer. An answer can come much faster than its
  client reads it: a JSON answer comes at once, and a Sandbox can be short of CPU for a time. So the buffer of one
  answer holds up to 16 MiB, about 100,000 events of a stream, and a client that reads slowly gets each byte. Each
  answer has 1 MiB for itself, and all answers together have 64 MiB more, so clients that stop reading do not fill the
  memory of `proxy`. The answers of one token hold at most 16 MiB of those 64 MiB: one Agent alone whose client stops
  reading cannot cut the answer of another Agent. When the buffer is full, because the client stopped reading or fell
  that far behind, `proxy` ends that client's answer. When a client goes away, the call does not end. In each case
  `proxy` reads the upstream's answer to its end, and the request keeps its place of the 4 until then. So a client that
  stops reading, or that goes away, hides no usage. Only the withdrawal of the token ends the call. A stream gives its
  output only at its end, and the provider bills the output that the model made before a cut. So when the withdrawal
  cuts a call of `/v1/messages` before its last usage or its answer comes, `proxy` counts the call's `max_tokens` as its
  output: the most that it can have spent. It does the same for each other 2xx answer whose last usage it did not read:
  an answer that broke, and a stream that ended whole but whose last usage line is longer than the 64 KiB that the count
  reads. Workspace code that starts long calls just before the Turn ends therefore cannot hide their output. So `proxy`
  refuses with a 400 a request to `/v1/messages` with no `max_tokens`, and a `max_tokens` that is not an integer from 1
  to 1,048,576, which is above the output limit of each model: no count can be larger than a model can spend, and no sum
  of counts can wrap. The count of such a call is high and never low; only its input is not known when the cut comes
  before the provider gives it. That is the usage of the Turn's Settlement. A count of tokens is not usage. The token is
  in the Sandbox, so Workspace code can read it and call the model while that Turn is open (ADR-0076): the Usage of its
  calls is counted on that Turn and stops with it. The answer to the withdraw also gives `failed`, the count of the
  Turn's calls that failed upstream (ADR-0087).

- **The name decides, and `proxy` dials it.** On a port that the Sandbox reaches, `proxy` takes a connection's target
  from the connection itself: the TLS name, or on port 80 the `Host` header, lowercased and without a trailing dot
  (ADR-0084). The Egress list decides which targets the Sandbox may reach, and `proxy` refuses all others. An
  Intercepted host gets the leaf of that one name (see "Certificates"). `proxy` offers HTTP/2 and HTTP/1.1 there, and
  gives no session ticket. Each permitted name has the same address, so a client could use one HTTP/2 connection for two
  names; each leaf names one host, and a request whose `Host` or `:authority` is not the TLS name gets 421. Per request:
  - The method must be GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS, else 405. A server that answers TRACE echoes the
    request, the value among it, back to the Agent. A header name with `_` gives 400: `x_api_key` is not `x-api-key` to
    the strip, but some servers read it as one.
  - An encoded `.` or `\`, or a control byte, in the path gives 400 on every host. `proxy` removes dot segments and
    reads `\` as `/` and `..;` as `..`, so IIS and Tomcat cannot read a different path. On a host where jr2 judges the
    path (a host of a Held secret that has `paths`, a host of a bound or per-run Repo, the cache's route among them, and
    a target of the config), an encoded `/` gives 400 too, and so does the path decoded once when it holds an encoded
    `.`, `/`, `\` or `%`: the double-encoded forms (`%252e`, `%252f`, `%255c`, also `%25%32%65`, whose hex digits are
    encoded). There the path is checked after the dot segments go, a path outside the secret's `paths` gives 403, and
    the upstream gets the path that jr2 judged. On each other host an encoded `/` goes upstream as the client wrote it,
    neither decoded nor encoded again, because an npm registry (`/@scope%2fpkg`) and GitLab (`group%2frepo`) read it as
    a part of one segment; `proxy` encodes only each byte that a path must hold encoded (`{`, `"`, a byte above 0x7f). A
    credential header sent twice gives 400.
  - The swap: in each header that the secret names, the Stand-in alone becomes the value, and a token scheme and the
    Stand-in becomes that scheme and the value. The token schemes are `Bearer`, `Token`, `ApiKey`, `Bot` and `SSWS`, in
    any case: each is a scheme whose credential is the token itself, so a tool that sends one of them (`gh` sends
    `token <Stand-in>`) works with no setting. An entry that states `scheme` names one scheme, and then the swap changes
    that scheme and the Stand-in alone: neither the Stand-in alone nor a scheme of the list. A scheme is compared by its
    ASCII letters alone, one space is between the scheme and the Stand-in, and the scheme goes upstream in the case that
    the client wrote. `proxy` refuses at its load a `scheme` that `jr2 up` would refuse, an empty one among them, and a
    `scheme` on a secret that rides a Basic pair. The operator refuses each of these at converge too: a stated empty
    `scheme` is a refusal, not an absent one. For a secret that rides a Basic pair, a Basic pair whose password is the
    Stand-in gets the value as its password: `proxy` decodes the pair, puts the value in place of the password, keeps
    the user, and encodes the pair again, as git sends a token. A Basic pair whose password is already the value of such
    a secret is carried unchanged, toward that secret's own host alone: the host handed back the product of the swap, as
    an LFS server puts the batch request's pair into its upload and verify actions. Each other pair is answered by
    `proxy` itself, so the compare with the value is a test of a guess that the host never sees. So the compare is in
    constant time, and it is bounded for each such secret: after 16 wrong pairs, one compare comes back each second, and
    a pair beyond that gets a 429 before any compare. A right pair gives its compare back, so a client that sends only
    right pairs is never slowed. No other form is swapped: a scheme that is neither in the list nor stated
    (`Negotiate <Stand-in>`), a Basic pair of a secret that does not ride one, and `Basic` with a bare Stand-in. Such a
    header is not the product of a swap (below), so the upstream gets neither the Stand-in nor the value in a form that
    the config does not state. Nothing else is rewritten. The Stand-in chooses the secret: when several secrets are
    bound to one target and one header, the header gets the value of the secret whose Stand-in it carries. So two MCP
    servers of one service, with two tokens, can be in one Custodian (ADR-0079).
  - Every credential header that is not the product of a swap is removed, also on a host that the Egress list marks
    `intercept: true` and that no secret is bound to. A request to a host that a Held secret is bound to gets 403 when
    it has no swap, and it never leaves `proxy`: `jr2 custodian: <target> needs the stand-in of <NAME> in <headers>`.
    Two cases differ:
    - When an entry of the Egress list also names that host, a request with no swap is carried, with every credential
      header removed. So Workspace code can read a public repository on a host that it also has a token for.
    - When a secret bound to that host rides a Basic pair, a request that carries no credential header at all gets 401
      with `WWW-Authenticate: Basic`, and it never leaves `proxy`, unless an entry also names the host: then the first
      case applies, and the host answers for itself. git sends no credential before a 401, and only then asks its
      helper, which answers the Stand-in. A request with a credential that is neither a Stand-in nor such a handed-back
      pair still gets 403.
  - `proxy` opens its own TLS to the target, verifies the chain against the roots and the user's `caBundle` and the name
    against the target's certificate, and adds no header either way. It removes `Alt-Svc` from each answer. Redirects
    pass back unchanged.
  - When the target gives no valid answer, `proxy` answers 502, with a body that names the target and says what jr2
    knows about the request. There are two texts, because the first would be false after a request went out:
    - `jr2 custodian: <target> could not be reached: <reason>`, when no byte of the request was sent: the lookup failed,
      the connect failed, or the TLS handshake failed. A TLS failure says why, in words that a user can act on:
      `the Custodian does not trust the certificate of the host, or the certificate is not for this name (a private CA must be in harness.caBundle)`,
      `the host may not accept TLS 1.2 or later with an ECDHE cipher suite, which is all that the Custodian offers`, or
      `the host closed the connection before the TLS handshake ended`. LiteLLM's own TLS, which speaks TLS 1.0 only,
      gave the last one.
    - `jr2 custodian: <target> did not answer; the request may have reached it: <reason>`, when the request, or a part
      of it, went out. The target may have the request, so a `curl -X POST` or a `gh api` call to a bound host can write
      twice when the Agent sends it again.

    The status is 502 for both. No code reads the words: the engine's provider adapter reads the status, and an Agent's
    own tools show the body to the model. With the body, every caller sees that the Custodian gave the answer, and for
    which target. An answer that ends after it started is not replaced: the caller sees its stream end. Neither text
    holds a value or a Stand-in.

  - Bodies stream both ways. A request has no total timeout; an idle stream has an hour; a client that goes away ends
    the upstream request.

  Each other target that the Egress list permits is a Tunneled host: `proxy` carries its bytes unchanged, after the dial
  guard.

- **The dial guard is in the dial.** Each connection that `proxy` or the Effector opens to the outside goes through one
  check, in the dialer itself (`net.Dialer.Control`), so the address that it judges is the address that it connects to:
  each address of a name is judged, and a name that changes its answer gains nothing. It reads an IPv4-mapped address as
  the IPv4 address, and the IPv4 address inside a NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`) address as that IPv4
  address.
  - It refuses each address that has a zone (`fe80::1%eth0`), first, also for a target that the config names exactly: no
    range contains an address with a zone, so no check below could judge it.
  - It always refuses an address of the pod's own interfaces, also for an exact name: a dial to it reaches each listener
    of each container of the pod. It reads them one time in its process, and refuses each dial when it cannot read them.
  - It always refuses a loopback, link-local (the cloud metadata address included, and AWS's `fd00:ec2::254`),
    unspecified, multicast or reserved (240.0.0.0/4) address, an IPv4-compatible (`::/96`) or IPv4-translated
    (`::ffff:0:0:0/96`) address, which no real host has, and an address of the local-use NAT64 prefix `64:ff9b:1::/48`,
    where the network chooses where the IPv4 address is, so the guard cannot read which address a translator connects
    to.
  - It refuses a private address (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, fc00::/7, fec0::/10) and
    each pod and Service range of the cluster, unless the person who wrote the config named the target exactly: an exact
    name of the Egress list, or the URL of a model, an MCP server or an Effect in the config. `jr2 up` reads the
    cluster's ranges, each node's `podCIDRs` and each ServiceCIDR object, and writes them into the config of each
    Custodian and of the Repo cache. The config holds at most 16 ranges, and no range is cut: the Service ranges come
    first, and while there are more than 16, the pod ranges or the Service ranges of one family, whichever are more,
    become the one smallest range that holds them. A `*.` entry and `["*"]` never reach such an address, because the
    owner of the name, not the person who wrote the list, chooses its address.

  `proxy` and the Effector use one guard. The Repo cache's guard has the same rules, the pod's own addresses included,
  in a copy that one table of cases tests with this one
  ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)). A refused dial is refused like a
  refused name, with a `reason=guard` line. The second barrier is the Custodian's own NetworkPolicy, which admits no
  Custodian to another (ADR-0084).

- **The log is a contract.** One line per decision on `proxy`'s stdout, in the log form of
  [ADR-0087](0087-jr2-tells-what-it-does.md): the family `jr2.custodian`, `action=` first, then `key=value` pairs, and
  no date. The form is the promise, and the lines here are examples whose keys can grow:
  `action=ready secrets=… hosts=N repos=N` when its rules and each value are read,
  `action=intercept target=… secret=… method=… status=…`, `action=tunnel target=… port=…`,
  `action=refuse target=… port=… reason=…`, and for the resolver `action=refuse via=dns name=… type=… reason=…`. A
  refusal of a value at the start is `action=refuse secret=… reason=value error=…`. A name that the resolver answers
  writes no line. `proxy` writes at most 20 refusal lines in a second, then one line with the count of the others,
  `action=refuse dropped=N` (ADR-0084). Each value goes through the form's quote, escape and bound of 300 bytes, so a
  name from a Sandbox cannot add a pair or a line. A refusal before a name is known (plain bytes where only TLS is
  carried, a port with no entry) names the port. Never a header value, a body, a path, a query, a value, a token of a
  Turn or a Stand-in. A start that fails writes `action=exit step=<config|start|listen> error=…` on stderr, and `proxy`
  exits.
- **A Custodian is Ready only when `proxy` serves.** `proxy` is ready when it has read its rules, has each leaf, and
  listens on each port. The operator writes the Sandbox CR only after the Custodian is Ready (ADR-0001), so no Sandbox
  starts before its `proxy` serves it. A value that is bad at the start does not hold the pod back: `proxy` refuses the
  requests that need it (above), so a Workspace whose other secrets are good can work, and the line names the cause.
- **The config surface** (`jr2.config.ts`,
  [ADR-0018](0018-instance-agents-are-definitions-jr2-assembles-the-harness.md)): the top-level `secrets` list, whose
  entry is
  `{ name; value | valueFrom.secretKeyRef; hosts?; headers?, default `authorization`, `x-api-key`, `x-goog-api-key`, `api-key`; paths?; scheme? }`,
  and `harness.catalog` (a catalog provider id → `{ baseUrl }`). The list serves both sides (ADR-0068).
  `harness.provider.secret` names the entry of the custom provider's key, as `mcp.<name>.secret` names an MCP server's;
  with no `hosts`, that entry is bound to the host of `baseUrl`. So that host is a DNS name (R5); a provider with no key
  can be at an address, because it holds no Held secret. `loadConfig` checks the shape in both worlds, and that the list
  holds each name that a field of the config gives.
- **Naming is placement: a Custodian's `proxy` holds the Held secrets that something of its placement names.** Placement
  is read, never declared (`secretPlacementsOf`), and an entry's `hosts`, `headers`, `paths` and `scheme` are its
  binding, where and in which form `proxy` may put the value, never its placement:

  | Custodian              | The Held secrets that its `proxy` holds                                                                                              |
  | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
  | A Sandbox's Custodian  | the names its `workspace()` lists under `secrets: [...]`, the model keys of its Agents, and the secrets of the MCP servers they name |
  | The Instance Custodian | the model keys of the `"none"` Agents it hosts, and the secrets of the MCP servers they name                                         |

  A model key is claimed by the PROVIDER: an Agent names its model, and jr2 knows which keys that provider reads
  (`MODEL_KEYS`; `harness.provider.secret` for the custom provider). An Agent's Turns run in the Harness of the
  Workspace below which it is declared, down to the next `workspace()`, unless it is `"none"`, whose Turns run on the
  Instance Harness ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)). An MCP server's secret is claimed
  by the Agent that names the server in its `mcp` list (ADR-0079), and held where that Agent's Turns run. Of these, a
  Sandbox can spend only what its `workspace()` lists (above). Listing a model key under a `workspace()`'s `secrets` is
  allowed: it gives Workspace code that key to spend, and `jr2 up` says so in its report. A name that a `workspace()`
  lists and that the list does not hold is refused, with the line to add. An entry that nothing names, no `workspace()`,
  no provider, no Effect, no MCP server that an Agent or an Effect names, goes nowhere, and `jr2 up` warns. `jr2 up`
  reports per Custodian: `Workspace of workflow "coding": Custodian holds ANTHROPIC_API_KEY (provider), JIRA_TOKEN`.

  `jr2 up` alone checks the claimed entries (`heldSecretsOf`), host-side, because `.env` values are absent in-cluster.
  The refusals of R5, R7 and R8, which read no cluster, also run in the Instance check, so `jr2 up` makes them before it
  builds or applies anything, and `jr2 check` makes them too. An entry that no Custodian claims is not checked as a Held
  secret:

  | #   | Refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
  | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | R1  | A known model key (`MODEL_KEYS`) in `harness.env` or `sandbox.env`, or as a key of a Secret or ConfigMap that `harness.envFrom` or `sandbox.envFrom` names.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
  | R2  | A Held secret's name that is `JR2_*`, or a name of any role of `packages/operator/testdata/reserved-env.json` (below): a proxy or trust variable, a variable that loads code from a path (such as `LD_PRELOAD` or `NODE_OPTIONS`), or a name of the Agent's own env (`PATH`, `HOME`, `TMPDIR`, the CPU hints, git's system config).                                                                                                                                                                                                                                                                                                                                                                                                        |
  | R3  | One name held twice, or held and set by `harness.env` or `sandbox.env`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
  | R4  | Not exactly one of `value`/`valueFrom`; an empty value; a byte outside `0x20`–`0x7E`; leading or trailing space.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
  | R5  | A claimed entry with no `hosts` where no default exists; a wildcard, userinfo, a non-`https` scheme, a bare-host path, a bad port. A host that `proxy` refuses at its load: an address in any spelling (an IPv4 or IPv6 address, a name whose last label is a number, `localhost` and each name below it; ADR-0084), or a name that is not labels of letters, digits, `-` and `_` of 1 to 63 characters, at most 253 in all. Each host is checked, from a `hosts` entry, `harness.provider.baseUrl`, `harness.catalog.<id>.baseUrl` or an MCP server's `url`. A leaf of the Sandbox's CA names a name, and the Custodian checks the host's certificate against that name.                                                                  |
  | R6  | A `headers` entry that is not a lowercase token, or that frames or routes the request; a duplicate; explicit `headers` on an MCP server's secret that leave out `authorization`, where the Harness sends its Stand-in. A `scheme` that is not an RFC 7235 token of at most 64 characters, or that is `Basic`; a `scheme` other than `Bearer` on an MCP server's secret.                                                                                                                                                                                                                                                                                                                                                                    |
  | R7  | `provider.secret` with a non-`https` `baseUrl`; a non-`https` catalog `baseUrl`; an MCP server with a `secret` and a non-`https` `url`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
  | R8  | A catalog key that is not a known provider, or that is the custom provider's id.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
  | R9  | Explicit `hosts` on a known model key that leave out where a carried Agent's provider sends its calls, or on an MCP server's secret that leave out the host of the `url` of a server that names it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
  | R10 | A `secretKeyRef` whose Secret or key does not exist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
  | R11 | A name of the user's env that is jr2's own, in an entry or as a key of an `envFrom` source with its prefix. `harness.env` and `harness.envFrom`: a `JR2_` name, the roles `trust`, `proxy` and `loader` of `packages/operator/testdata/reserved-env.json`, `HOME` and `PATH`. `sandbox.env` and `sandbox.envFrom`: a `JR2_` name, and the roles `trust`, `proxy`, `loader` and `container`. Also an `envFrom` prefix that starts with `JR2_`, an entry with no value or with two, a name that is not a variable name, and a name set two times.                                                                                                                                                                                            |
  | R12 | A `paths` entry that does not start with `/`, or holds `..`, `;`, `\`, `%2e`, `%2f` or `%5c`; explicit `paths` on an MCP server's secret that do not cover the path of the server's `url`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
  | R13 | A held value that also reaches the Harness or the Sandbox: its Secret loaded by `harness.envFrom` or `sandbox.envFrom`, its key read by a `secretKeyRef` of `harness.env` or `sandbox.env`, or its literal set by one of them. A Secret or a ConfigMap of the Kit's named by any of the four (`packages/operator/testdata/kit-secrets.json`): each name that starts with `jr2-`, and a Sandbox's own Secret. A Secret that a `git.credentials` entry names (`sshKey`, `push.sshKey`, `sign.sshKey`, `sign.gpgKey`): each key of it, and of a push Secret, is held, also when another rule holds one key of the same Secret. A `valueFrom` that is not exactly one of `secretKeyRef`, `configMapKeyRef`, `fieldRef` and `resourceFieldRef`. |
  | R14 | A Held secret's name that is also a key of a Secret or ConfigMap that `harness.envFrom` or `sandbox.envFrom` names. The message names the source, the key and the Held secret.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

  The user's env has two tiers, and no value of one reaches the other. `harness.env` and `harness.envFrom` are the env
  of the `harness` container of each Custodian, the Instance Custodian's too, and of the check container of the provider
  check pod ([ADR-0019](0019-one-converging-command-against-the-current-context.md)): what the Harness process needs,
  such as a provider's region. `sandbox.env` and `sandbox.envFrom` are the env of the `sandbox` container of each
  Sandbox: what the Agent's tools and builds need
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)). No other container gets
  either: not `proxy`, not `effector`, not the User Container, not the Docker daemon's container and not a Command pod.
  `jr2 up` writes each literal value of a tier into that tier's own Secret (`jr2-harness-env`, `jr2-sandbox-env`), so no
  value is in a pod spec or in a converged ConfigMap. No container gets an `envFrom`. `jr2 up` reads the key names of
  each `envFrom` source, never a value, and checks them by the rules above. Then it writes each key into the converged
  facts as an entry of its own, a `secretKeyRef` or a `configMapKeyRef`. A key that is not a variable name with its
  prefix reaches no container, and `jr2 up` warns. So a value that changes in the source reaches the next pod, and a key
  that is added to the source reaches no pod until a `jr2 up` checks it. An `env` entry wins over an `envFrom` key of
  the same name, and of two sources with one key, the later source wins, as Kubernetes orders an `envFrom`. A tier has
  at most 256 entries: its `env` and the keys of its `envFrom` together. In each container, jr2's own entries come after
  the user's, so jr2's value wins for a name that both set.

  R1, R13 and R14 exist because the Harness uses a Held secret and never holds it, and the Agent reads each value of the
  Sandbox: a real value in `harness.env` is a value in the container that holds the engine, and one in `sandbox.env` is
  a value that Workspace code can take out. Each Secret and each ConfigMap that the Kit makes in the namespace has a
  name that starts with `jr2-`: the Instance's token and key, each Custodian's and each Effector's Secrets, the literal
  values of each tier, the clone and push Secrets of `git.credentials`, a Caller's token, the digests of the Callers and
  the Hooks, the Secrets of each provider check pod, and each `proxy`'s config with its signed capability. R13 refuses
  the prefix and not a list of names, so an object that the Kit adds later is the Kit's at once. The user's config names
  no `jr2-` object; the operator lets an entry read its own tier's literal Secret by the entry's own name alone, as
  `jr2 up` writes it. A `fileKeyRef` reads a file of a volume of the pod, and each volume of the pod is jr2's, so a
  `valueFrom` takes the four kinds above and no kind that Kubernetes adds later. `up` reads each `envFrom` source: a
  Secret or a ConfigMap that does not exist, or that `up` cannot read, fails the converge (ADR-0019), because no check
  can see its keys. `jr2 up` makes each refusal first. The operator makes again, at converge, each one that it can
  check: the names, the kind of a `valueFrom`, the references to a held key or to a Secret or a ConfigMap of the Kit's,
  a Held secret's name in each tier, and a known model key, of which it keeps its own list (a test compares it with
  `packages/orchestrator/testdata/model-keys.json`). It reads no Secret, so only `jr2 up` reads the keys of an `envFrom`
  source. The operator checks again the name and the reference of each entry that `jr2 up` writes for a key, and it
  refuses converged facts that have an `envFrom`.

  Each message names the config path, never a value, and says what to write instead. A SigV4 or ADC credential in
  `harness.env` is warned about, not refused. A known model key with no `hosts` is bound to the host its provider's
  calls go to: the host of `harness.catalog.<id>.baseUrl` when set, else pi's catalog host. The key and the calls then
  read one config and cannot drift. An MCP server's secret with no `hosts` is bound to the host of the `url` of each
  server that names it, in the header `authorization`, in the same way. `MODEL_KEYS` is pi's data at the pin, written as
  plain data by `just model-keys` (a script in `@jr2/harness`) at each pi bump, so the CLI has no pi dependency. A test
  in `@jr2/harness` checks the table against pi, and checks that the file is the script's exact text. So a pi bump that
  moves a provider, or a hand edit of the file, fails the default gate until the recipe runs.

- **A catalog provider can move to a gateway.** pi has no env var for a catalog provider's base URL. It hands the
  provider the model it is given. So `proxy` sends the calls of each model of that provider to the gateway's `baseUrl`,
  and the catalog's other facts ride along. The model id sent upstream is the catalog id, so the gateway must serve that
  name (a LiteLLM `model_name` alias).
- **Certificates: one CA for each Sandbox, made by its `proxy`.** At its first start, `proxy` makes a CA with name
  constraints for the Sandbox's Intercepted hosts: each host that a secret that the Workspace grants is bound to, the
  host of each Repo of the Workspace
  ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), each host that its
  Egress list marks `intercept: true`, and the names of jr2's own routes. A per-run Repo's host is known when the
  operator composes the pair, so `proxy` gets it at its start. The constraints are critical: they permit these names and
  no other name below them, and no address. When one of these names is below another, the constraints also permit the
  other names below the upper one, because an exclusion of them would also exclude the lower name. `proxy` issues one
  leaf for each of them, each for one name, never a wildcard, and then drops the CA's key, which it never writes. So no
  key that can sign a leaf for a Sandbox exists while its Agents run, and the CA cannot vouch for a host outside its
  constraints. `proxy` keeps the leaves in a memory volume that it alone mounts, so a restart of its container keeps
  them; a new Custodian pod serves no old Sandbox
  ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)). The operator reads the CA's certificate from
  the Custodian pod with its public keys (ADR-0058), and gives it to the Sandbox in its template (ADR-0001). Keys are
  ECDSA P-256. The Instance Custodian has no Sandbox, so it has no CA.
- **Trust in a Sandbox is in the system store of each container, in variables and in one file of `/work`.** The init
  container of a Sandbox writes two files beside the guest agent ([ADR-0005](0005-sandbox-pod-composition.md)):
  `extra.crt` (the user's `caBundle` and the Sandbox's CA) and `bundle.crt` (the roots, `caBundle` and the Sandbox's
  CA). Each container of the Sandbox pod, and the container of a Command pod, mounts a volume in memory on
  `/etc/ssl/certs`, the folder of the system store. So a program that reads only that store trusts the Sandbox's CA,
  also one that starts with an empty env.
  - **The container of the Sandbox Image keeps its image's own store.** The preflight
    ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)) runs in that image with the
    image's folder in view. It copies the folder into the volume, with its links and its folders (OpenSSL's hash links,
    Debian's `java/cacerts`), and then writes the bundle, `ca-certificates.crt`: the image's own bundle with `extra.crt`
    after it. So a CA that the image's owner put in the store stays trusted. An image with no bundle gets `bundle.crt`.
    On an image of the RHEL family `/etc/ssl/certs` is a link to `/etc/pki/tls/certs`, so the mount is on that folder,
    and the name of its bundle, `ca-bundle.crt`, becomes a link to the bundle that the preflight wrote.
  - **The `user` and `dockerd` containers and the container of a Command pod get jr2's bundle.** They do not run that
    preflight (a User Container can have no shell), so they mount a volume that the init container fills with
    `bundle.crt`, under both names. There jr2's bundle replaces the image's store (below). The volume is in memory, with
    a `sizeLimit` of 16Mi: the init container writes the bundle, at most 4 MiB, to a temporary file and renames it, so a
    restart of it holds two copies for a time. The volume of the Sandbox Image's store has the same limit.
  - **Each such mount is a whole volume.** A Kata guest resolves a `subPath` of an emptyDir on the node: the container
    got an empty folder at the path of the bundle, and nothing reported an error (measured on Kata 4.3.1;
    [ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)).
  - **The variables are for the clients that do not read the system store.** The container of the Sandbox Image and the
    container of a Command pod have `NODE_EXTRA_CA_CERTS`, which names `extra.crt` and adds it to Node's own roots;
    `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `CARGO_HTTP_CAINFO`, `PIP_CERT`,
    `DENO_CERT` and `AWS_CA_BUNDLE`, which name the bundle of the system store; and `UV_NATIVE_TLS=true`. Each program
    there has them, a person's shell too. The User Container gets no variable of jr2's (ADR-0005). These names are
    jr2's. One table, `packages/operator/testdata/reserved-env.json`, lists each env name that is jr2's own, with its
    role: `trust` (these ten, `SSL_CERT_DIR`, `GIT_SSL_CAPATH`, and `NODE_TLS_REJECT_UNAUTHORIZED`, which turns node's
    TLS check off; jr2 sets it nowhere), `proxy` (the proxy variables and `NODE_USE_ENV_PROXY`; each reader refuses a
    name of this role in any ASCII case, such as `Https_Proxy`, because programs read these names in more than one
    case), `loader` (a variable that makes node, OpenSSL, glibc or ld.so load code from a path, such as `LD_PRELOAD`,
    `NODE_OPTIONS` and `OPENSSL_CONF`, or that makes node write files to a path, `NODE_V8_COVERAGE`), `container` (what
    jr2 sets in the container of the Sandbox Image: `PATH`, `HOME`, the CPU hints) and `domain` (what the Harness sets
    in the env of each program that it starts in the Sandbox: `TMPDIR`, git's system config). The operator, `jr2 up` and
    the Harness each keep their lists, and a test of each compares them with the table. No Held secret takes a name of
    any role, because its Stand-in is an env value of that name in each program of the Sandbox: `jr2 up` refuses it
    (R2), the operator at converge, and the Harness at its start. A `JR2_` name is jr2's too: `jr2 up` refuses it as a
    Held secret's name, and the operator refuses it too. The env of a Workspace and of a command refuses each role but
    `domain`, and each `JR2_` name, because a name that they set would replace the trust, the route or the code that jr2
    gives; the Harness starts no program in a command's container, so a `domain` name there replaces nothing.
    `sandbox.env` refuses what a Workspace's env refuses (R11). `harness.env` refuses `trust`, `proxy`, `loader`,
    `HOME`, `PATH` and each `JR2_` name (R11): the Harness process takes no CA, no proxy, no code from a path and no
    `HOME` or `PATH` but its own. Its image starts node by its full path, and the Harness starts no program by a search
    of `PATH`. The operator also takes the trust variables from the list that sets them, so the two cannot differ.

  A copy of `bundle.crt` is in `/work`, for what has no env of jr2's: git in the User Container reads it through the
  checkout's own config (ADR-0005), and Workspace code mounts it into a container that Docker starts
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). Workspace code can
  change that copy, and then breaks only its own trust. "Roots" are the Mozilla roots of the Node that runs `jr2 up`,
  which the `jr2-ca` ConfigMap carries with `caBundle`; `proxy` and the Effector verify their upstreams against the same
  file, and never against a CA of jr2's. A ConfigMap that carries the roots is applied server-side, so client-side
  apply's annotation does not limit its size.

- **Every Secret is applied server-side.** A client-side apply copies the whole object into its
  `kubectl.kubernetes.io/last-applied-configuration` annotation, so the values of a Secret are then in plaintext for
  each reader of its metadata. So `jr2 up` applies each Secret that it writes server-side. The field manager is `jr2`,
  with `--force-conflicts`, because jr2 is the only writer of these Secrets. A `stringData` goes as `data`, because a
  server-side apply owns the fields that it names, and `stringData` is write-only. On a Secret that an older `jr2 up`
  applied client-side, the first server-side apply migrates it: kubectl (1.26 and later) moves the fields of the
  client-side manager to `jr2`, so that apply removes the annotation and each key that it does not name, and `jr2` is
  then the only manager (measured on kind with kubectl 1.35.9). When that migration fails, kubectl only writes a warning
  on stderr. So after each apply of Secrets, a fallback removes the annotation
  (`kubectl annotate … last-applied-configuration-`). The removal of an annotation that is not there changes nothing, so
  the fallback needs no record of what was removed. When the fallback fails, `jr2 up` writes one warning that names the
  Secrets, and the converge goes on. The rule is in the apply seam (`kubectlAdmin.apply`), so a Secret that a later
  change adds is applied in the same way. The values go on stdin, never in argv. No ConfigMap holds a value.
- **Objects.** `jr2 up` declares, and each `proxy` reads. The converged ConfigMap of an Assembly holds, for each
  Workspace key, what that Custodian's `proxy` holds and serves: names, bindings, headers, paths and the Egress list,
  never a value. The ConfigMap `jr2-instance-custodian` holds the same for the `proxy` of the Instance Custodian, whose
  Egress list is empty. `jr2-held-secrets-<key>` holds one placement's literal values, labeled `jr2.dev/held-pod`, and
  `jr2 up` deletes the one that no kept Assembly names. Only `proxy` mounts it: no Harness, no Effector and no container
  of a Sandbox does. A Workspace key is `ws-<digest>`, the digest of its registered workflow and the placement route to
  its `workspace()`: the `actors` slot keys down to its `workspace()`, a wrapper's body skipped, where a plain Machine
  invoked inline adds xstate's generated invoke src for that hop (`xstate.invoke.<index>.<state id>`), held so it can
  never equal a slot key. `jr2 up` computes it from the state node, and the Orchestrator reads it off the live actor
  tree and writes it into the Workspace object (ADR-0001), so both derive one key. A Workspace that `jr2 up` never
  walked has no facts, and the operator refuses its object, naming `jr2 up`. A wrapper's body adds no hop, so a
  `workspace()` reached through another `workspace()`'s body (`workspace(workspace(...))`,
  `workspace(pool(workspace(...)))`) has the outer one's key: `jr2 up` refuses that Machine, with or without a secret,
  since the secrets of the two could not be kept apart, and names the fix (the inner `workspace()` under a key of a
  plain Machine's `actors`, which has a route of its own). A Workspace reached through a Machine object handed to
  `spawnChild`, which no walk can see, fails at provision with the slot form. One function builds, from a placement's
  facts, what its Sandbox gains and what its `proxy` holds. Each placement calls it, so they cannot drift.

## Considered options

- **Envoy as the Custodian's engine**, with jr2's rules as its configuration and a Lua filter for the swap. It parsed
  TLS and HTTP with code that jr2 did not own. Rejected: each Sandbox has a Custodian of its own (ADR-0084), so the
  program must be small, and a Go `proxy` held about 8 MiB in a trial on kind. What decided a credential was jr2's own
  Lua program in any case. The dial guard there needed a filter of the lookup that Envoy marks work-in-progress and
  outside its threat model; the older check judged one address of a name, and Envoy then connected to the next one,
  which nothing judged. In Go the check is in the dial. Envoy's `credential_injector` was not usable either: it is
  alpha, it fails on a trailing newline, and it replaces a header without seeing the Stand-in.
- **jr2's own proxy in Node.** Rejected: it brings the engine's kind of dependency tree into the container that holds
  the keys.
- **A secret Stand-in, minted for each pod.** It kept Workspace code from spending a model key while the Harness and
  that code were in one pod. Rejected: the listener now decides, and a secret Stand-in needs a writer of a Secret for
  each pair, which neither the Orchestrator nor the operator is (ADR-0001).
- **The Harness holds the model keys.** It is outside the Sandbox, so no Workspace code reads them. Rejected: the
  Harness holds the engine and its dependencies and reads what a model and a Sandbox send, and a key in it is a key in
  the largest program of the Custodian.
- **The Orchestrator serves MCP for the Menu.** Rejected. It puts a transport and session handling in the control plane,
  and keeps the MCP SDK on both ends, to carry two plain HTTP calls.
- **Drop pi's catalog and name every model as a custom provider.** Rejected by the user: the catalog holds the model
  facts the user would have to copy by hand.
- **iron-proxy.** It intercepts every host and cannot pass one through. The Sandbox Image is the user's, and its tools
  may not trust a jr2 CA.
- **mitmproxy, Squid.** mitmproxy streams SSE only if the addon asks, and its swap is code jr2 writes anyway; Squid
  brings the GPL and a poor CVE record.
- **Intercept every host.** Rejected for the iron-proxy reason: a tool that does not trust the jr2 CA would then fail on
  every host, not only on the Intercepted ones.
- **A CONNECT listener, where the CONNECT target decides.** A client reaches it through `HTTPS_PROXY`. Rejected: the
  Fence brings each connection to `proxy` with no setting in the client (ADR-0084).
- **A CA whose key `proxy` keeps, to issue a leaf when a name is first asked for.** Rejected: a Sandbox's Intercepted
  hosts are fixed with its Assembly, so each leaf can be made at the start, and then no key that signs for the Sandbox
  exists while its Agents run.
- **One CA for the Instance, with no name constraints.** Rejected: its key lives as long as the Instance, and it can
  sign a leaf for any name.
- **Trust in variables alone, with no mount over the image's store.** Rejected: a program that reads only the system
  store, or that starts with an empty env, fails TLS to an Intercepted host, and each toolchain has a variable of its
  own, which jr2 must know.
- **One file mounted over the bundle of the store, with a `subPath`.** Rejected: on jr2's RuntimeClass the container
  gets an empty folder at that path when the file is in an emptyDir (measured, ADR-0085), and the path of the bundle
  differs between the Debian and the RHEL families. A `subPath` of a ConfigMap does give the file in a Kata guest
  (measured), but a ConfigMap cannot hold the roots of the image, and it would put the roots into one more object for
  each pair.
- **The swap changes the Stand-in after any scheme.** Rejected: the scheme tells the upstream how to read the
  credential, so Workspace code would choose a reading of the value that the config does not state.
- **The swap changes `Bearer` alone, and each other scheme is stated in the entry.** Rejected: `Token`, `ApiKey`, `Bot`
  and `SSWS` carry the token itself, as `Bearer` does, so the list adds no reading of the value, and an entry for `gh`
  would need a setting that states nothing new.
- **The dial guard refuses each private address, also for an exact name.** Rejected: a company's own git host and
  registry have private addresses, and the person who wrote the exact name chose that host.
- **A raw `envFrom` on the container**, with the source as the user named it. Rejected: a key that is added to the
  source after `jr2 up` reaches the container with no name check, such as a loader or proxy variable, a model key or a
  `JR2_` name.
- **A list of the Kit's Secret names and prefixes**, in place of the whole `jr2-` prefix. Rejected: each new object of
  the Kit needs a new entry, and an entry that is missing is a value that a tier can read.

## Consequences

- **What this closes, and what it does not.** No Agent can take a model key: `proxy` holds it, outside every Sandbox and
  outside the Harness. Workspace code can still **spend** a key through `proxy` while its Sandbox lives, on any path
  `paths` allows, when the `workspace()` grants that key, and a model key while a Turn of a guest harness is open. Even
  then the key itself stays in `proxy`. A key with admin rights can mint a new key, and a minted key is one the Agent
  can take away: use a key with no admin rights, and narrow `paths`. The User Container is in the same Sandbox, and a
  human in it cannot read a key either.
- **Response echo.** Responses pass unchanged, their headers too: on the model route of a guest harness, the provider's
  answer headers (its request id, the organization id, the rate-limit state of the key) reach the Sandbox. An upstream
  that echoes the full credential in a response hands it to the Agent. The echo goes further than the Agent: an error
  text of a provider goes into the Settlement, an Incident, the Orchestrator's log and the store unchanged. Providers
  mask keys in errors; jr2 does not scrub responses: a compressed answer passes any scrub, and a scrub with holes
  invites a trust that it does not earn.
- **A Stand-in is worth nothing away from its listener.** Sent to a Tunneled host, it arrives as it left. A caller that
  sends a Stand-in to the Orchestrator gets 401 on every route (`auth.test.ts`).
- **jr2 owns the edges of HTTP at the boundary.** Go's standard library parses TLS and HTTP, and jr2's code decides each
  edge that this ADR states (the methods, the underscore, the path, the doubled header, the two 502 texts). Each is a
  test of `proxy`'s own suite, which runs the program against local HTTPS upstreams under their own CA, with the Go
  tests of the kit. It checks the swap, the Basic swap, the 401 to a request with no credential toward a Basic host, the
  carry of such a request when an entry also names the host, a git fetch and an LFS download through `proxy`, the strip,
  403 with no Stand-in, a model key's Stand-in that the Sandbox's port does not swap, 405, 400 and 421, a Tunneled name,
  raw TCP by name, a wildcard that carries TLS and HTTP only, the dial guard by each range, by resolved name and by each
  address of a name, each 502 text, SSE timing, abort, a 302, the refusal of a bad value and a changed value, the log,
  the model route with a live token, a withdrawn one and a second request at a time, and the Anthropic SDK with no proxy
  setting.
- **One container holds every Held secret of its Sandbox, and no more.** A fault in `proxy` gives the keys of one
  Workspace and the model keys of its Agents. The keys of the Custodian's wires, the Effect secrets and the push and
  signing keys are in other containers (ADR-0058, ADR-0068), and another Sandbox's secrets are in another pod.
- **Clients that do not trust the Sandbox's CA** fail TLS to an Intercepted host: a client whose store is not a PEM
  bundle (a JVM's `cacerts`), a client with a pinned certificate, and a client that reads a bundle at another path than
  the two that jr2 writes in `/etc/ssl/certs` (on the RHEL family, a file under `/etc/pki/ca-trust`). They fail closed
  and send nothing. A client that must show a client certificate to the host fails there too. Tunneled hosts still work
  for each.
- **In the `user` and `dockerd` containers and in a Command pod, jr2's bundle replaces the image's store.** A private CA
  baked into such an image, and not put in `caBundle`, stops being trusted there, and a store of another form in that
  folder (Debian's `java/cacerts`) is hidden. The fix for the CA is `caBundle`
  ([ADR-0020](0020-private-ca-trust-is-a-named-concept.md)). The container of the Sandbox Image keeps its image's store.
- **Signing credentials cannot be held.** A SigV4 or ADC credential signs the request with the secret, and a Stand-in
  cannot be swapped into a signature. `jr2 up` warns. The fix is the Effector (ADR-0068): a signing credential is a real
  value there, in a container where no Workspace code runs, and a credentialed `command`
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)) runs the signing tool
  (`terraform`, `aws`, `gcloud`) in a Command pod with that one secret. `ANTHROPIC_OAUTH_TOKEN` is held like a key, but
  pi sends a Stand-in as `x-api-key`, which an OAuth token cannot ride; hold it as `ANTHROPIC_AUTH_TOKEN`
  (`Authorization: Bearer`) instead.
- **A Sandbox's Intercepted hosts are fixed at its start.** Its CA's key is gone before the Sandbox starts, so no leaf
  can be added while it lives. A new Intercepted host applies to the Sandboxes of the next Assembly, as each change of
  the Egress list does (ADR-0084).
- **The walk reads definitions, not Turns.** A Custodian's model keys come from the models that its Agents' definitions
  name. A Turn whose invocation overrides the model with another provider's (`AgentTurnInput.model`) finds no target for
  that provider at its `proxy`, and the call fails with an answer of `proxy` that names the provider. This holds in a
  Workspace and on the Instance Harness alike. The fix is a definition that names the provider.
- **TLS-only bindings.** A key for a plain-HTTP endpoint is refused (R7). A LAN `llama-server --api-key` needs TLS and
  its CA in `caBundle`, or no key.
- **No proxy chaining.** `proxy` cannot forward to a corporate proxy. R11 says so rather than fail silently.
- **The dial guard is a control.** A Custodian is a pod of the cluster, and it dials the names that a Sandbox may reach.
  Without the guard, a name that resolves to the metadata address would give a Sandbox the node's metadata service. The
  guard knows the cluster's ranges only as `jr2 up` reads them, so `jr2 up` refuses a cluster whose nodes state no pod
  range (a CNI that gives pod addresses from pools of its own) and a cluster with no ServiceCIDR object, which
  Kubernetes has from 1.33 ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)).
- **The `@kind` tier's model wants a key.** Its fake provider serves HTTPS under the tier's CA and refuses a request
  without the key, which `harness.provider.secret` names, so every turn in the tier crosses `proxy`, in both placements.
  A Rule proves that the key is in no env and no file of a Harness container or of a Sandbox.
- **The provider preflight crosses `proxy`.** A provider's key is held. So `jr2 up` checks the provider from a Check pod
  that is made as a Custodian is made: its check container calls each model through a `proxy` of its own, on the
  loopback, with the stock Harness's `provider-preflight.ts` (ADR-0019). The check has its own copies of the objects
  that it reads, and its check container holds Stand-ins only, as a Harness does. The check runs before `jr2 up` writes
  an object that the Orchestrator or a Custodian reads. A wrong or missing key, no egress to the bound host, and a
  gateway that does not answer fail the converge, not a Turn.
