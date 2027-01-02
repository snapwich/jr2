# An Effect is an actor slot, and runs at most once unless marked idempotent

An Effect is work a Machine does outside itself. A Machine already runs Agents and Gates as actors (ADR-0049); work such
as running the tests had no place of its own, so an author either asked an Agent to do it (and trusted its word) or
wrote a raw xstate promise that a restart ran again. jr2 builds seven kinds: `command`, run a program in the Workspace;
`http`, call a URL — with a JSON or text body, or a Worktree file as its body; `push`, push a Worktree's branch to its
Repo Slot's Binding; `dispatch`, start a run of a registered Workflow, on this Orchestrator or another's
([ADR-0071](0071-a-run-starts-a-run-through-a-dispatch-effect.md)); `mcp`, call a tool of an MCP server, or read its
resource or get its prompt
([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)); and
`script` and `query`, run a function of the Workflow
([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)). Beside them, `worktree()` is
a kit Effect on the `command` machinery that cuts a Worktree
([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)). An Effect that holds a secret runs in an
Effector ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). A `command` that
names a secret can run Workspace code with that secret, so it runs in a Command pod, and so does a `command` that pins a
commit or names files (below). A `dispatch` with no target runs in the Orchestrator's own process, the one Effect that
does: it starts the run through the run host and holds no secret.

## Decision

- **An Effect is an actor slot beside `agent()`.** `actors: { tests: command(["pnpm", "test"]) }`, invoked as
  `src: "tests"`, with an `onDone` that routes on its output. xstate gives the rest: the Effect stops when its state
  exits, its input persists with the snapshot, a `src` typo is a compile error, and `.provide()` is the unit-test seam.
  The slot carries its parts as plain data — kind, placement, timeout; a `command`'s argv and the secrets it names; an
  `http` Effect's method, fixed host, the names of the secrets it names and whether its body is a Worktree file; a
  `push`'s `pin`, `sign`, `squash`, `force` and `slot`; an `mcp` Effect's operation, server and tool; a cut's `expect` —
  which `jr2 up` prints and the Machine doc carries, read without running anything. A packaged Machine may leave an
  `http` url (whatever its body), a `command`'s argv, or an `mcp` Effect's server or tool Open (`open` in its place),
  and the name of one secret its auth, a header or a command's `secrets` names (`secret(open)`; never in a url), for the
  composer to bind once with
  `customize(machine, { effects: { <slot>: { url } | { argv } | { secret } | { server } | { tool } } })` — one object
  with both keys for an Effect with two Open parts
  ([ADR-0054](0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md)); the slot then carries the
  Effect built again with the bound parts, and an Effect still Open runs nothing: its state's `onError`. An Effect
  written inline (`invoke: { src: http({...}) }`) is refused at build and at load, with the slot form in the message:
  xstate gives it a generated key that moves when a state is renamed, so the ledger, the report and the Machine doc
  would name it by a number, and `customize()` — `provide`, keyed on `actors` — could not reach it. The same rule holds
  for `agent()` and `workspace()` (ADR-0049): a Part is a key of `actors`, and every Effect kind is one (the brand
  `isEffect` reads).
- **Between a pick and its work: `fromPick`, `paramsOf`, `answer`.** All optional; a plain mapper is legal.
  `fromPick(def, fill)` is the `input` of a state a pick enters: the pick's params flow into the Effect's input by name,
  `fill` returns only what the Machine adds, and the sum is checked against the Effect's input type — the security
  boundary in one expression (what the Agent supplies, what the Machine adds). The type check catches a missing or
  mistyped key; it accepts an extra one, so the load walk refuses a param that is no key of the input (below). An Open
  argv's input is one string per key, so the type check catches neither for it: a slot the bound argv names that the
  input does not supply faults when the Effect starts (ADR-0054). The state a pick enters is a child of the Agent's
  state when the Agent must read the Effect's output as its answer, or a sibling when the pick ends the Agent's work
  (the Turn ends before the Effect runs, and no Agent reads the output). A child state is necessary but not sufficient:
  the route after the Effect must also stay in the Agent's state (`onDone: "ready"`), because a route that leaves it
  ends the Turn when the Effect ends, and no Agent reads the output. The `fromPick` docs show both shapes, the child one
  with a route back to `ready` and a `finish` pick, because one shape alone left the author to guess the other. The
  alternative, a child state whose `onDone` leaves, is rejected for the example: it behaves almost as the sibling does,
  and an author who copies it to see a result gets nothing. `paramsOf(event, def)` reads the same params for a plain
  mapper. `answer(({ context, event, chain }) => …)` is an xstate action that sets what the Agent reads when its pick is
  answered (ADR-0024); `chain` is every reply since the pick, oldest first, each a link typed by its slot
  (`{ kind: "output", src, output }`) or by the Machine's events (`{ kind: "event", event }`); its order and length are
  not typed. A link is a reply from outside the Machine; the events it sent itself are skipped. The value is JSON on the
  wire and in the hold; one with no JSON form sets nothing. An `answer` shapes only the pick of the Agent whose state it
  is written below (on a state's entry or exit, or on a transition of a state, at or below that Agent's state). On a
  transition below no Agent's state it shapes the pick of the Agent whose event took the transition — the sender of a
  pick, or the Agent whose pick started the child whose done or error event it is — and the other Agent's pick keeps its
  default answer; when one Agent slot is invoked by two states, it shapes the pick at the same invoke as the pick that
  sent the event or started the child, and none when that pick is not being answered; an event that names no Agent
  shapes the pick in its own send, and outside one shapes no pick while two Agents' states are active; on an entry or an
  exit below no Agent's state it sets nothing. One action object written in several places runs from each by that
  place's rule alone, never by their sum (ADR-0024): as each Machine's actor is created, before its first state is
  entered, the run host gives each place a copy of its own (`placeAnswers`, `packages/orchestrator/src/turns/pick.ts`).
  An `answer` an `enqueueActions` enqueues runs from the place the enqueuing action is written: the copy given to that
  place hands each action its `collect` enqueues, at any depth, the same seat. The load walk cannot see inside an
  `enqueueActions`, so one enqueued on an entry or exit below no Agent's state sets nothing and is not warned. That
  writes xstate internals — a state node's `entry` and `exit` lists, the `actions` of the transition objects xstate
  selects from `transitions`, `always` and `initial`, and an `enqueueActions`'s `collect` — as ADR-0007's re-arm reads
  the timer table; raw-xstate tests that pin those shapes are the canary for an xstate bump. A child's error is no link,
  and by default the Agent is not told (ADR-0024); an author who wants it told writes `answer(...)` on the `onError`
  route. An Effect never takes that route for an outcome: every outcome is output. A Machine that decides from an
  outcome that its work did not succeed fails with `fail()`
  ([ADR-0073](0073-a-machine-fails-a-run-with-fail-and-an-uncaught-failure-ends-it-failed.md)), whose Failure also
  arrives on `onError`, at the invoke of a child Machine; `isFailure` tells it from a defect.
- **argv, never shell text.** Each entry is one argument; `arg("x")` is one argument filled from the invoke's input. The
  Harness spawns `argv[0]` with no shell. `sh -c` is the author's explicit choice, in the argv, and its result is not a
  trusted verdict.
- **Placement follows the kind and what it names; it is never authored.** A `command` with no secret, no `pin` and no
  `files`, an `http` Effect whose body is not a Worktree file, and a `push` each have one place: the Sandbox, the
  Instance Effector, and the Effector of the Custodian of the Workspace whose body invokes it. An `http` whose body is a
  Worktree file is placed in that Effector too, and a `command` with a secret, a `pin` or `files` runs in a Command pod,
  which that Effector drives (below). A `dispatch` with no target runs in the Orchestrator's own process, the Placement
  `orchestrator`, and the one Effect that has it; with a target it runs in the Instance Effector
  ([ADR-0071](0071-a-run-starts-a-run-through-a-dispatch-effect.md)). An `mcp` Effect runs in the Instance Effector,
  because in v1 it calls a remote server only. The function of a Script runs in a script pod, and the function of a
  Query in a query pod (ADR-0090). There is no `placement:` key and no kind per placement: a secret, a `pin` or `files`
  places a command, the body places an `http`, and the target places a `dispatch` — one name per thing, so there is no
  `upload` kind beside it (ADR-0068).
- **A `command` with no secret, no `pin` and no `files` runs in its Workspace's Sandbox**, as a child of the guest
  agent, at the Harness's call
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)): the image's user, the
  Sandbox Image's tools, the same env and Stand-ins as the Agent's `bash` (ADR-0059), the plain values of its own `env`,
  and no credential of its own. The Harness serves it on `/exec/:id`, on the Harness's wire as every Harness route
  (ADR-0058); the Instance Harness has no Sandbox and refuses it (ADR-0031). Outside a `workspace()` a command is
  refused at invoke. Its cwd is the Worktree its input names (`worktree`), which is required under Repo Slots, because a
  Workspace that only clones has no Worktree for a default to name (ADR-0075). In a Workspace with no Repo Slot its cwd
  is `/work`, which the Workspace's steps share — named in the start, never left to the guest agent, whose own cwd is
  the Sandbox Image's `WORKDIR`.
- **`worktree()` runs on the `command` machinery.** `actors: { cut: worktree({ expect? }) }`, with the input
  `{ path, branch, from? }` or `{ path, detach }`: a step of the Harness, whose commands the guest agent runs in the
  Sandbox (ADR-0075), no new wire kind, marked idempotent. Its outcomes are `ready | refused | unknown`, and its output
  is the contract in ADR-0075. Each thing that an Agent's word can cause settles `refused`, with nothing changed, and
  never goes to `onError`. A settled `ready` row in the ledger holds the cut's Repo Slot, path and branch, and it is the
  one thing a `push`, a `command` in a Command pod and an `http` file body read for their target. The Orchestrator
  writes these three fields from what it sent to the cut, and takes only the head from the cut's answer. The answer is
  the last line of an exec in the Sandbox, and each process there can write it (ADR-0076). An answer that names another
  slot, path or branch settles `unknown`.
- **Every outcome is output**: `exited | invalid | timeout | killed | unknown` for a `command` (`killed` with the signal
  that ended it, also when jr2 stopped a `command` in a Command pod; when the program caught the stop's SIGTERM and
  exited, it is `exited` with its code, D1); `response | invalid | unreachable | refused | unknown` for an `http`
  Effect; `pushed | rejected | diverged | unknown` for a `push`;
  `returned | invalid | refused | unreachable | input-required | unknown` for an `mcp` Effect; ADR-0090 has those of a
  Script and a Query. Only an Effect with an `output` schema settles `invalid` (below). A command not found is `exited`
  127, and a bad Worktree adds no outcome: a `command` settles `exited` 127 with the reason in its tail, and an `http`
  file body settles `refused`. Every union here is open: `worktree()`, `push`, `command` and `http` each hold a stand-in
  member, so that no author can write an exhaustive check and a later outcome is no break; the `mcp` union holds one
  too. A start over the bytes an Effector reads (ADR-0068) is sent nowhere and settles as its kind's own outcome — an
  `http` `refused`, a `push` `rejected` at stage `start` (nothing pushed), a `command` in a Command pod `exited` 127
  with the reason in its tail, the Effector's own form for a command that could not start — since an Agent's param (a
  squash message, an argv part) can reach the bound; a path segment that is empty, or that has a part `.` or `..` when
  it is split at `/` and `\` (a proxy that decodes `..%2F` would leave the definition's url with the Effect's secret),
  and a file body's path that is a symlink, leaves the Worktree, is absolute, is a FIFO or has more than one link, are
  `refused` with nothing sent — an Agent's param can cause each. `onError` is only a jr2 or config defect: no Workspace,
  a `command` with no `worktree` under Repo Slots, an argv slot with no value, an input that misses the definition's
  schema (for a Script and a Query it is `invalid`, ADR-0090), no Effector to send to, an Open part nobody bound.
- **An `output` schema gives a parsed value.** An `http`, a `command`, an `mcp.call` and an `mcp.read` take one. A
  `command` with a secret does not, and it is refused when the Machine loads: its `value` would leave the Command pod
  also with `tail: 0`, and a program of the repository can put there a form of the secret that the scrubber does not
  know (ADR-0068). The author parses that output in a Script, which holds no secret. A good answer then has `value`,
  which the schema gives, in place of the raw answer, so the snapshot does not hold a body beside its own parsed value:
  an `http` output drops `body`, a `command` output drops `stdout`, and an `mcp` output drops `text` and `structured`.
  For an `http`, a good answer is a status of 200 to 299 and a JSON body that the schema accepts; for a `command`, exit
  code 0 and such a `stdout`, which jr2 parses whole, to at most 1 MiB, before `tail` cuts it; for `mcp`, a result that
  is not an error and that the schema accepts. For an `mcp.call` the schema reads `structured` when it is there, else
  the `text` as JSON. For an `mcp.read` it reads the `text` as JSON, never `structured`, which is always the protocol's
  list of `contents`. An answer that the schema refuses, or one that was cut, is the outcome `invalid`. It keeps the
  status, because the Machine must know that a write went out. A status that is not 200 to 299 stays the outcome
  `response`, so a Machine can route on a 404.
- **Three helpers read the output of each Effect.** `passed(output)` is true when the Effect did its work, and it is a
  type guard. It is never true for `invalid`, so with an `output` schema it also says that the schema accepted the
  answer:

  | Effect               | `passed(output)` is true for                                              |
  | -------------------- | ------------------------------------------------------------------------- |
  | `command`            | `exited` with code 0                                                      |
  | `http`               | `response` with a status of 200 to 299                                    |
  | `mcp`                | `returned` with a result that is not an error                             |
  | `script` and `query` | `returned`                                                                |
  | `push`               | `pushed`, also when it is `unchanged`                                     |
  | `dispatch`           | `started`; with `wait: true`, `settled` with the status `done` (ADR-0071) |
  | `worktree()`         | `ready`                                                                   |

  `returnedOf(output)` gives the `value`. It is `undefined` when `passed(output)` is false, or when the Effect has no
  `output` schema; a Script and a Query always have one. `faultOf(output)` gives the reason as text, and it is
  `undefined` exactly when `passed(output)` is true.

- **A Script and a Query are kinds of Effect whose work is a function of the Workflow** (ADR-0090). A Script starts
  programs in the Sandbox, and a Query makes calls that read. Each one is an actor slot, as every kind is. A call that a
  Query makes is not a slot, and it has no row in the ledger.
- **An `http` Effect is a definition plus one function.**
  `http({ method, url, headers?, auth?, input?, request?, body?, output?, timeout?, maxBody?, idempotent?, reads? })`.
  The url's scheme and host are literal — a secret, named with `secret("name")`, may sit only in its path, through the
  `text` template, and one after a `?` or a `#` is refused when the Machine loads — so the host is fixed by the
  definition and never a param. A url left Open is fixed by the composer's `customize()` instead, once and before any
  run, under the same rules (ADR-0054); a file body does not change that rule. `auth` is `bearer(secret(…))`,
  `basic(user, password)` or a `text`. A secret the auth or a header names may be `secret(open)`, whose name the
  composer binds once in the same way; one in the url is refused. `request(input)` returns the run's part alone: `path`
  segments, `query` and a JSON or text body. `query` is a record of query parameters: the Effector encodes each key and
  each value, and it refuses a key that the definition's url has. So an Agent's param reaches a path segment, a query
  parameter or a body, never the host, a header or a secret. It runs in the Instance Effector, which builds the request
  and holds the secrets (ADR-0068); the Orchestrator sends the call and holds none. The place of the Effect sets the
  default of `maxBody`, for an `mcp` Effect too, and the definition does not: 64 KiB for a state, 1 MiB for a state with
  an `output` schema, and 4 MiB in a Query. `reads: true` on an `http` with `POST`, or on an `mcp.call`, is the author's
  statement that the call changes nothing, and a Query takes such a call only with it (ADR-0090). The body of an `http`
  may instead be a Worktree file, `body: file(path, { segments?, contentType?, sha256? })`: the file's path relative to
  the Worktree its input names (`worktree`), which needs a cut's settled row, as a `push` does — or to `/work` itself in
  a Workspace with no Repo Slot (ADR-0051), the folder its steps share — and the url's path segments — each a value or a
  function of the input; no `request` is written beside it, since `file()` carries the run's part. Such an `http` is
  placed in the Effector of the Custodian of the Workspace whose body invokes it, and `jr2 up` refuses one that no
  `workspace()` invokes, where no Worktree exists to read. `sha256` is the hash that the author expects, a value or a
  function of the input: the Effector holds the whole file and compares before it sends a byte, and a hash that differs,
  or a value that is not 64 lowercase hex characters, settles `refused` with nothing sent. So an Agent cannot change a
  file between the state that approved it and the upload. The output of a call with a file body gives the sha256 of the
  bytes that were sent. It is sent with `PUT`, `POST` or `PATCH`. The Effector asks the Sandbox's guest agent for the
  file, and reads only the bytes that it is sent (ADR-0068). The guest agent opens the file with its safe open, the one
  that reads a Handoff's files too
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)): `openat2` beneath the work
  root — `RESOLVE_BENEATH`, `RESOLVE_NO_SYMLINKS`, `RESOLVE_NO_MAGICLINKS`, `RESOLVE_NO_XDEV`, non-blocking — then
  `fstat`: a symlink at any component (one that stays inside included), `..`, an absolute path, a FIFO, a directory and
  a file with more than one link are refused, in words, as output. The content type is `file()`'s `contentType` or a
  `content-type` header of the definition's, not both: a definition with both is refused when the Machine loads ("write
  one of them", as for `auth` beside an `authorization` header). With neither it is `application/octet-stream`. A later
  body form (a multipart file and fields) is one more body on `http`, never a kind.
- **An `mcp` Effect has the shape of `http`, with a server and a tool in place of a url.**
  `mcp.call(server, tool, { input?, output?, timeout?, maxBody?, idempotent?, reads? })`,
  `mcp.read(server, uri, { output?, timeout?, maxBody?, idempotent? })` and
  `mcp.prompt(server, name, { input?, timeout?, maxBody?, idempotent? })`
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)).
  `server` is a name of the `mcp` block of `jr2.config.ts`, so the server's url and its secret are the config's and
  never a param; the secret is the Effect's Effect secret, placed in the Instance Effector (ADR-0068). `server` can be
  Open for each of the three; `tool` for `mcp.call`; a read's `uri` and a prompt's `name` are the author's. `jr2 up`
  refuses an `mcp` Effect whose server the `mcp` block does not declare, or whose server is a stdio server, and prints
  the `mcp` block entry that declares a remote server, and the `customize()` line for an Open server. `input` is the
  schema of the tool's arguments (a prompt's arguments are strings), and the invoke's input is the arguments, which
  `fromPick` fills from a pick's params: an Agent's param reaches the arguments only. An Effect's `timeout` replaces its
  server's `timeout` for that Effect; with none, the server's applies (60 seconds by default). The outcomes:
  `returned { isError, text, structured?, truncated? }` — the server answered the call, `isError` being the tool's own,
  `structured` its `structuredContent`, typed `unknown`, and `truncated` set when the Effector cut `text` or dropped
  `structured` at the bound (ADR-0068), and a reason keeps at most 1 KiB of a server's error message; `refused` — the
  request did not run: the server answered a 3xx or a 4xx status (a 401 or a 403 included) at any step, the handshake
  too, refused the handshake, or answered the request with the JSON-RPC error `-32700`, `-32600`, `-32601` or `-32602`
  (a request it could not read, an unknown method, an unknown tool, bad arguments), or answered a read with `-32002`
  (the resource does not exist); or the Effector sent nothing because the server or its secret is not in its config, the
  second match behind the `jr2 up` refusal; `unreachable` — nothing of the request was sent: the name did not resolve,
  or the connection, TLS or the handshake failed otherwise (a 5xx, the timeout, an answer that is not MCP's, a handshake
  that names an MCP revision the client does not speak); `input-required` — the server asked for input, which jr2 does
  not give, so the Machine routes it: the error `-32042` (URL elicitation required), after which the tool did not run,
  or an `elicitation/create` request, which the client declared no capability for and which comes while the tool runs,
  so the tool may have begun; jr2 does not send the request again, and a Machine that invokes the Effect again after a
  Gate can run a part of the tool two times; `unknown` — the request was sent and no answer came (the timeout, a reset,
  a stream that ended first and that the server did not give again from its last event id), or the server answered with
  a 5xx or with another JSON-RPC error, after which the tool may have acted. `idempotent` is the author's mark alone;
  the server's `idempotentHint` is ignored. `mcp.read` and `mcp.prompt` settle the same outcomes, and their `returned`
  is `{ text, structured?, truncated? }`: for a read, `text` joins the text of the resource's contents and `structured`
  is the `contents` list, with a blob given only as its `mimeType` and size; for a prompt, `text` joins the text of the
  prompt's messages and `structured` is the `messages` list. `mcp.prompt` takes no `output` schema.
- **A `command` in a Command pod:
  `command(argv, { secrets?: { NAME: secret("x") | secret("x").path }, env?, stdin?, pin?, files?, worktree?, idempotent? })`.**
  A secret, `pin: true` or `files` places it there: it runs in a Command pod of the Workspace whose body invokes it
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)), with no `placement:` key,
  and so does one whose `secrets` name `secret(open)`, whose name the composer binds (ADR-0054). Its Effect secrets are
  in `secrets`, apart from `env`: `env` takes plain values only, and a name in both is refused. Each `env` value and
  `stdin` is a literal of the definition or a file of the Instance, never a value of the input: a `NODE_OPTIONS` from
  the input can make the author's program run another file beside the secret. Its argv may run a file the Agent wrote,
  so the pod holds only the secrets that the command names, and nothing of jr2's. Under Repo Slots its input names its
  Worktree (`worktree`), but not with the option `worktree: false`, which starts it in an empty folder.
  `worktree: false` is refused with `pin`; with a `from` file, because the input names no Worktree to read it from; and
  on a command with no secret and no `files`, which has no reason to leave the Sandbox, and which jr2 never runs in the
  Sandbox in silence. It is permitted with files of the form `{ to, text }`. To run against a commit, that path needs a
  cut's settled row with a branch, as a `push` does: a path alone does not name the target of a credential. With none it
  settles `exited` 127, and nothing runs. It runs against one commit: the tip of that row's branch when it starts, or,
  with `pin`, the commit the Effect's input names (`{ sha }`, one a Gate approved). With `files` and no `pin` it runs
  against no commit, and the pod holds only those files (ADR-0068). Otherwise the Command pod holds a clone with that
  commit checked out, fetched by its id (ADR-0068), so the Agent's uncommitted edits are never seen. That checkout runs
  no LFS filter, so each Git LFS file in it is its pointer (ADR-0053): a command that must read a large file's contents
  there is not served. The answer carries `dirty: true` beside the output when the Sandbox's guest agent says that the
  Worktree held uncommitted edits: a status against the Worktree's own HEAD, never the pin, so the commits the Agent
  made after an approved one are not edits; when it cannot tell, it says dirty. That is the Sandbox's word, and it
  decides nothing. The child's env is what `env` and `secrets` name, a secret as its value or its file's path, plus
  `PATH`, `HOME` and `TMPDIR`, and nothing else. `PATH` is the image's own, and `argv[0]` is looked up there: the tools
  are the author's, in the image that the Workspace states for its Command pods (`effector: { image }`, resolved as a
  Sandbox Image is) or in the Workspace's Sandbox Image. Its cwd is the checkout, when it has one. Its output is
  scrubbed as it streams, in the Effector, before each stream is cut to its tail (ADR-0068). The Agent's files are the
  author's choice to run (a tool's plugins, a `local-exec`, a `credential_process`), so "no program the Agent's files
  name runs" is not claimed for it. Its claims are three: for a command whose argv runs no file of the commit and reads
  each file of `files` only as data, the Agent never reads or spends the secret; the tool sees one commit, or only the
  files that the command names, and not the live Worktree; and the output is scrubbed. A command whose argv runs a file
  of the commit or of `files` gives that file its secrets, and with a tail can give them to the Agent: its author sets
  `tail: 0` (ADR-0068), which keeps the output from the Machine and from the run's feed. A Workspace with no Repo Slot
  has no commit, so there a command that runs against one is refused, by `jr2 up` and at invoke. Two forms run against
  no commit, and they are permitted there: a command with `secrets` and `worktree: false`, and a command with `files`
  and no `pin`, whose `from` reads `/work`, as an `http` with a file body does (ADR-0051). The refusal of a command with
  a secret names these two forms as the fix, and the refusal of a `pin` says to declare a slot. A run of the live files
  under a credential is the claim this kind exists not to make.
- **A `push` pushes a Worktree's branch to its Repo Slot's Binding**, from the Effector of its Workspace's Custodian:
  `push({ pin?, sign?, squash?, force?, slot?, timeout? })`, with `worktree` in its input and no `to` and no `branch`.
  `slot` stays static: a Machine with one slot leaves it out, and a Machine with two names it. The Orchestrator finds
  the cut's settled row in the run's ledger, by the path and this Sandbox, and tells the Effector which branch to
  publish. An Agent can change all of git in the pod, and it cannot change that row. With a read of HEAD,
  `git switch main` would publish `main`. With an input key, a Chart could aim at any remote branch. A push with no row,
  a row of another slot, or a detached Worktree is `rejected` at stage `start`. The ledger key is (slot, branch). The
  local name equals the remote name, so an Agent, a Gate and a person in the pod all see the real branch. Its credential
  is the push credential of the `git.credentials` entry the Repo Slot's url falls under (ADR-0051): the operator matches
  the url the run binds — static, per-run or `customize()`-bound, one path — and mounts that entry's push folder into
  the Effector, which holds only those entries and matches the push's url as the operator does. The Effector never opens
  the Agent's repository: it mounts nothing of the Sandbox (ADR-0068). Each call makes a new bare repository in the
  Effector's scratch, configured by jr2 under a cleared environment. It asks the Sandbox's guest agent for the commit id
  of that branch, and for a bundle of that commit, which the guest agent makes with git in the Sandbox, bounded in size
  and in time, without the commits that the cache's refs hold. The Effector fetches those from the Instance's cache
  (ADR-0051), imports the bundle as data (`index-pack --strict` with a bound on its input, and a connectivity check),
  and pushes `<commit>:refs/heads/<branch>` to the Binding url, never to a remote of the Agent's config, and never to a
  local path (git's local transport runs that repository's config and hooks, and a path in the pod can be the Agent's
  own repository; only the binary's tests can allow one). So no config, hook, attribute or program of the Agent's runs
  in the Effector; a test plants each in the Agent's repository and proves none ran. What a bundle holds is the
  Sandbox's word, and the commit's id is the check: an object's id is the hash of its content, so the commit that the
  Effector pushes is the one whose id it pinned. A token goes Basic over https through a credential helper only — an
  `http://` url with a token is `rejected` with nothing sent — and the helper is the Effector binary
  (`effector git-credential`), which reads the token's file when git asks for the Binding's own host over https and
  answers nothing for any other; the Effector holds the token itself
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)); the clean repository
  follows no redirect, so neither the push nor the token reaches an origin outside the entry; an ssh key is copied into
  the call's directory (a Secret mount's mode is one ssh refuses), with `known_hosts` checked strictly. The commit is
  pinned when the push starts: the tip of that branch, never HEAD, or with `pin` the commit the input names (`{ sha }`);
  the Effector's first answer names it, and it is written to the intent row. A pinned commit the Agent pruned fails the
  import and is never substituted. `squash` makes one commit with the input's `{ message }`, on the published base: the
  Agent's tree, its author line and date, the Machine's message. It is a new commit, so it needs a committer. With
  `sign`, the signer is the committer, as for every signed copy. Without it (signing is optional, and `squash` is an
  option of its own), the matching `git.credentials` entry's `committer: { name, email }` commits it, at the Effector's
  clock — or, when the entry names no committer, its `sign` field's name and email. `jr2 up` refuses `squash` without
  `sign` only when the matched entry has neither `sign` nor `committer`, naming both fixes (a `committer`, or a signed
  push and its `sign` field), and the Effector refuses it at the start of the push for a slot the run or a `customize()`
  binds. `force` replaces what the remote holds. A Workspace with no Repo Slot has no branch to push, so a `push` there
  is refused, by `jr2 up` and at invoke (ADR-0051).
- **A push uploads its large files first.** When the commits that a push publishes hold Git LFS pointers, the Effector
  uploads their objects before it updates the branch. It asks the server's batch API first, with a download batch: an
  object that the answer gives a download action and no error, the server holds already, so it is not uploaded and needs
  no local copy. The question is a download batch because the batch API requires that answer of a server. That a server
  gives no upload action for an object it holds is only a recommendation, and a server that gives one anyway must not
  make a good push `rejected`. An object that the answer leaves out is `rejected` at once. The Effector asks the
  Sandbox's guest agent for each object that the server lacks, from the clone's `.git/lfs/objects`, else the Instance's
  cache, checks it against its oid, and copies it into its own scratch repository. An object that the server lacks and
  that neither store holds is `rejected`, naming its file and the cause: no file, bytes that do not match the oid, a
  file the guest agent refuses, or a read error. Then the Effector uploads with its own client of the batch API, and no
  `git-lfs` runs ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)): an upload
  batch, and for each object that the answer gives an `upload` action, a PUT of its bytes to that href and a POST to its
  `verify` href (the `basic` transfer). An object with no upload action is one that the server holds. After the upload,
  the Effector asks the same download batch again, and the server must hold each object that went up: a PUT and a verify
  that succeed do not prove that the server stored the object. The server is the first of `lfs.pushurl`, `lfs.url`,
  `remote.origin.lfspushurl` and `remote.origin.lfsurl` of `.lfsconfig` at the Binding's base, as git-lfs chooses for an
  upload, else the one that git-lfs derives from the push url. A push url is honored because a repository that names one
  can read from a server that takes no upload, a mirror; the same scheme and host rule applies to it. The upload spends
  the push credential and follows ADR-0051's LFS rule: an ssh server only on the push url's host; the token goes to a
  batch API only under the push url's own path (scheme, host, port, and the path with or without `.git`; a path with a
  `.` or `..` segment, an escaped `/` or a `\` is not under it), so an `.lfsconfig` that names another repository of the
  same origin gets none; an upload href of the batch answer of that batch API gets the token, after a 401, only on the
  push url's own origin (scheme, host and port), since the server that gives it is the Repo's own; an href of a batch
  API outside the push url's path gets no token, also on that origin, since that server chooses its path; and an href on
  any other origin gets only the headers of the batch answer. When a batch API outside the push url's path asks for a
  credential, the refusal says that jr2 sends the token only under that path; when an href on another origin asks, it
  says that jr2 sends the token only to the push url's origin. An ssh server is asked as git-lfs asks it with
  `lfs.sshtransfer=negotiate`, git-lfs's default: over the pure SSH protocol (`git-lfs-transfer`, with `put-object` and
  `verify-object`) when the server speaks it, else over https, at the href and with the headers that
  `git-lfs-authenticate` gives. Each question goes through the push's ssh command, so a server that speaks only one of
  the two takes the push, and the scrubber gets each value that `git-lfs-authenticate` gives. The cache's own git-lfs
  sets the same `lfs.sshtransfer`.
  - **Each dial of the upload goes through the dial guard (ADR-0059).** The LFS server's host is named exactly only when
    it is the push url's own host, and for an http(s) push url only at the push url's own port; for an ssh push url, the
    host at any port, because the batch API of an ssh url is not on ssh's port. The host of an href is named exactly
    only when it is the push url's own host and port. Each other host and port is the repository's or the server's word,
    so the guard judges its address: an href cannot reach a private, a loopback or a cluster address. An href with an
    address that has a zone, or on the host of the Instance's Repo cache, is refused before any dial. A redirect of an
    upload keeps its method and its scheme, goes at most 3 times, and goes to no other host and port when the request
    carries a credential (an action's header or the token). A redirect to another scheme is never followed: from https
    to http on the same host and port, it would send the credential in clear text.
  - **Each answer that the upload reads is bounded.** A batch answer is at most 16 MiB, and a longer one is refused, not
    cut, because the bytes after the bound would change what it says. It names at most the objects that its request
    asked about. The answer of an href (a PUT, a verify) is read to 64 KiB, of which only the status and its message are
    used. The answer of `git-lfs-authenticate` is at most 64 KiB, and one message of `git-lfs-transfer` at most 4 096
    packets and 16 MiB. A push of more than 10 000 LFS objects is `rejected`, with the fix (push the commits in smaller
    parts), so the batches of one push, 100 objects each, are bounded too. The headers of an action are bounded, because
    the scrubber holds each value in each of its forms: at most 32 headers, a name of at most 256 bytes and a value of
    at most 16 KiB, and for the distinct values of one push at most 32 MiB in the scrubber (the bytes of each form, and
    128 bytes more for each form). Above a bound the push is `rejected`, and a value is never cut: a cut value is a
    credential that the scrubber does not hold.

  A pointer is each blob that git-lfs reads as one, so a pointer that is not in the canonical form also gets its object
  uploaded. An upload that fails is `rejected`, and nothing is pushed: the branch does not move, though an object that
  went up stays on the server. Its output shows no query of a url, because an upload href can carry its credential
  there. A signed or squashed copy keeps the pointers, so it uploads the same objects.

- **`sign`: nothing unsigned leaves.** The Effector re-creates the Agent's commits, each signed with the entry's `sign`
  key — ssh (`ssh-keygen -Y sign`) by default, GPG allowed; a GPG key with a passphrase is refused, by name. The author
  line, its date included, stays the Agent's; the committer is the entry's name and email at the Effector's clock. The
  new commits are found by ancestry: the published tip must be an ancestor of the Agent's tip. When it is not, a
  read-only fallback pairs the published commits with the Agent's — `pair`, the newest of the ledger's pushes whose
  published commit is the remote's tip (its published commit and its source), then `cherry`, each published commit after
  the merge base paired with one Agent commit by a stable patch-id, author line and message (a merge by its tree and its
  non-first parents as mapped by the pairs made before it, the rule the map below keys a merge by) — and when nothing
  pairs cleanly the push is `diverged` and nothing is pushed — with `force` too: `force` replaces a remote branch that
  moved, and never stands in for a pairing. One case is neither: a squash push whose published tip is this squash's
  exact image — the source's tree, author line and encoding, the Machine's message, as its one parent the newest pair's
  published commit (on a first push, the merge base with the base), the committer name and email of jr2's squash
  committer (the signer with `sign`, else the entry's `committer`, above), and with `sign` a signature that verifies
  against the slot's signing key — is this push's own commit, sent again by a restore after the Effector lost it while
  the push in flight had no settled row; it settles `pushed`, `unchanged`, with the sync bundle and its own `squashed`.
  A full comparison of those fields, not a pairing. Dates and signature bytes are not compared: the restore sends the
  push at a later clock, and a signature need not be deterministic. A tip with this squash's tree, parent, author line
  and message under another committer, or with `sign` and no signature that verifies against the slot's key, is not
  jr2's own: the push is `rejected`, with no sync bundle and nothing pushed, and its reason says which. Then, on every
  push and before anything is signed, the same map runs over the new commits, oldest first, and a commit that has a
  published twin is replaced by that twin in the rewritten history; only the unmapped commits are signed. The twin is a
  ledger pair, taken as it is — each names the one exact commit a push published for its source, a signed copy or a
  squashed commit; the pairs of every push of the (slot, branch) are read, each only while the remote still holds its
  published commit, the newest push's when two name one source — or else a published commit after the commit's merge
  base with the remote's tip, each taken once, that has the commit's cherry key, read with the commit's parents as
  mapped so far (a merge of the Agent's own side branch keys on the published copies of its non-first parents), and is a
  faithful image of it: the commit's tree, and as parents the commit's own parents as mapped so far. Every commit the
  remote lacks must be one the call signed, or the push is `diverged`. `pushed` carries the published commit, its
  source, what the remote held before, how the new commits were found (`ancestry | pair | cherry`), `unchanged` when the
  remote already held it, `newCommits` (how many commits the published commit adds to what jr2 found held, the remote's
  branch and the Repo cache's refs as the push read them; `0` when jr2 found the published commit already held — the
  remote's branch or the Repo cache), `squashed: signed | unsigned` when the published commit is one squashed commit
  (absent for signed copies; it names what the published commit is, not what the push's options ask for: a commit the
  call made is named by its options, and the published tip that an earlier push made, which `pair` or `cherry` maps, by
  that push's own `squashed`, which its pair carries), and — whenever the published commit is not the Agent's own — the
  published commits as a bundle for the sync step (`git bundle create` of the published tip, with the Agent's tip as its
  prerequisite: the new commits, and the trees and blobs git adds beside them, which the Agent's store may already
  hold). The bundle is at most 32 MiB: it rides the push's answer as base64, about 43 MiB, and the Orchestrator reads at
  most 64 MiB of an Effector's answer. A larger one is `rejected` at stage `sign`, before anything is pushed, with a
  reason that tells the Agent to push fewer commits at a time. A push that publishes nothing new carries one too: when
  `pair` or `cherry` maps the published tip itself (a restore that sends a pinned push again, a push after a sync that
  did not finish), or the published tip is this squash's own (a restore that sends a squash push again), the Agent's
  branch still holds its own commits. The bundle never reaches the Machine. A push sends every pair the ledger holds for
  its Workspace and its (slot, branch) — one branch on one remote — oldest push first (`pairs`, omitted when there is
  none): each push that published, with its published commit, its source and its `squashed`; the Effector stays
  stateless. The pair stands for the published tip only while the remote still holds that push: a remote that moved past
  it (another writer) is paired by `cherry` or is `diverged`, never grafted onto. The Agent is never told to rebase: a
  rebase repair loses a reworded message and duplicates empty commits and merges. A published commit is never signed
  twice, for every signer and key type: a side branch the Agent made before the push and merges later carries the
  unsigned original of a commit the remote holds signed, which ancestry calls new, and the map replaces it by its twin —
  a merge the Agent made before the first push included, and, through the ledger's pairs, a side branch made before a
  squash and merged by any later push, whose commits the squashed commit stands for: the squash's pair maps its source
  to the squashed commit however many pushes came after it, so a side branch merged by one push and a branch made on it
  merged by the next publish only what is new. The pair maps a squash's SOURCE only, and that is a named limit: a side
  branch made at an earlier commit of the squashed range publishes the commits it descends from as signed copies beside
  the squashed commit. Those commits were never published, none is signed twice, and the trees are the Agent's; such a
  commit has no faithful twin, and mapped to the squashed commit the push would publish a false diff. The committer date
  stays the Effector's clock; a deterministic re-sign (the Agent's committer date) was rejected, since it rests on one
  key type's property, not GPG's or ECDSA's. A key alone does not pair: a commit the Agent reverts and applies again
  with cherry-pick has the key of the first one, and the first one's published copy has older parents, so paired with it
  the push would offer that older copy as the new tip — `rejected` as non-fast-forward without `force`, a rewind of the
  remote with it. The faithful image is the rule; the cherry fallback keeps its own, that the last paired commit holds
  the published tip's tree. The map's cost is bounded by the push's size.
- **The sync: after every push whose published commit is not the Agent's own, the Agent's branch moves to it** — signed
  copies, or one squashed commit, signed or not; the decision keys on `published` ≠ `source`, never on `sign` — in the
  Sandbox, at the Harness's call (`POST /sync`, on the Harness's mutual TLS, ADR-0058), from the bundle the Effector
  wrote, which the Orchestrator relays: the Effector writes nothing into the Sandbox. The Harness sends the bundle to
  the guest agent. Under a cleared environment and a config that names no hook, no fsmonitor, no alternate-refs command
  and no maintenance, and reads no commit-graph and no multi-pack-index, which an Agent can forge (ADR-0075), the guest
  agent verifies and unbundles the bundle (objects only), checks that the published tip is a commit with the source's
  tree (it reads no signature), answers `busy` when a rebase of the branch, or a merge, cherry-pick, revert or sequence
  in a worktree whose HEAD is the branch, is in progress, and otherwise copies each commit the Agent made after the
  source as its raw object with only its parents changed, then moves the branch with one `git update-ref <new> <old>` —
  a compare-and-swap, tried again from the new tip at most 3 times — so files, index, HEAD and stash do not change. It
  copies at most 1000 commits, and the whole sync has 5 minutes: each commit costs two git processes in the Sandbox, the
  Harness runs one sync at a time, and Workspace code can put any count of commits on the branch. Past either bound the
  sync is `not-synced` with the reason, and moves nothing; the next push decides, as for a rewritten branch. Its answer
  is a field of the push's output beside the outcome: `sync: synced | already | skipped | busy | not-synced`, with
  `syncReason` when it moved nothing (a push that published the Agent's own commit is `skipped`, with no call and no
  bundle; every other push is synced, one that published nothing new included, so a plain push of the slot after a
  squash is a fast-forward of the squashed commit). A Harness that cannot be reached answers `not-synced`; the push
  stays `pushed`. When the last push of a (slot, branch) answered `busy` or `not-synced`, jr2 runs its sync again before
  the next push of that key, in the Worktree of that push and with its bundle, which its row keeps until a sync finished
  or a newer push of that key published. The push never trusts the sync's answer: the Agent owns its repository and can
  move the branch at any time, so the next push derives everything again from the remote and the Agent's objects. After
  such a push the Agent reads, beside the output, what moved — signed copies of its commits with new ids, or its commits
  squashed into one commit, named "signed" only when it is — and that jr2 moved its branch to it, or did not and why;
  that its files, index and stash did not change; and that amending, rebasing or resetting the pushed commits makes the
  next push `diverged`. The Harness keys that paragraph on a synced push whose published commit is not the Agent's, and
  its words on `squashed`. A push in which jr2 counted no new commit (`newCommits: 0`) is still `pushed`, because the
  push ran and the remote's branch may have moved (a new branch at a commit the remote held on another branch). But
  `pushed` alone does not tell the Agent that its work did not go out: in a real Haiku 5.5 run, the model sent a
  `git commit` that failed and the push in one answer, the push published the branch at a commit the remote already
  held, and the model read `pushed` as its work published. So beside the output the Agent reads that jr2 counted no new
  commit in this push, that it found the published commit already on the remote or in jr2's copy of the remote, and that
  a change it did not commit before the push is not in this push. The words name where jr2 looked because the count
  reads the Repo cache, which fetches without pruning: a commit the remote dropped can stay there, and then a count of 0
  is not a fact about the remote, which is why the first clause names what jr2 counted. No @model claim reaches
  `newCommits: 0`, so no measurement has read these words. When the signed-copies or squash paragraph above also
  applies, it names "an earlier push" as the one that signed or squashed, so the two do not contradict. The Harness keys
  the sentence on `newCommits: 0` alone, and says nothing with no count. The count is optional on the wire: a live
  Custodian keeps the image it started with, so after `jr2 up` its older Effector answers `pushed` with no `newCommits`,
  and a required field would fault a push that reached the remote. A distinct outcome (`unchanged`, `up-to-date`) was
  rejected: every consumer of a push keys on `pushed` (the ledger's pairs, the sync, the Machines' guards), and a push
  that made a new branch did change the remote.
- **The process group ends with the exec.** Each exec leads its own group; its timeout, a kill, and its top process's
  exit each SIGKILL the group, so nothing that stays in the group outlives it. In the Sandbox a descendant that leaves
  the group (`setsid`) is not killed; it holds no credential. In a Command pod a descendant cannot outlive the pod,
  which ends with the command (ADR-0068). A descendant that keeps the output open does not hold the outcome. The output
  has `stdout` and `stderr` apart, and `ok`, which is true for exit code 0. `tail` bounds each of the two (default 4096
  characters). The full stream goes to the run's feed while the program runs, where each Caller with `read` on the
  Workflow gets it, also that of a program in a Command pod, which its Effector scrubs and streams (ADR-0068). `tail: 0`
  keeps neither of the two, and nothing that the program wrote goes to the feed: the feed has the start, and how the
  program ended. That is one rule for the option, in a Command pod and in the Sandbox. Only an `output` schema still
  gives its `value` or its `invalid` with `tail: 0`, in the output and so on the feed, because the author asked for it.
  Of a program that writes faster than the Orchestrator reads, the feed says how much is missing: a count of bytes for a
  Command pod, and of characters for the Sandbox. Each event of an Effect on the feed has the path of the Machine that
  invokes it, when that is not the root, because two workers of a Pool have one slot. A sentence of jr2 about the Effect
  is on it too, marked `by: "jr2"`, so it is not taken for what a program wrote. What jr2's own program for a cut writes
  does not go to the feed: it is text between two parts of jr2, and the end of the cut has its answer.
  `jr2 watch --output` and `jr2 run --output` print the stream, one line for each line of it
  ([ADR-0009](0009-cli-and-instance-interface.md)). The default `timeout` of a command is one hour.
- **A write-ahead ledger; no second fire the author did not mark.** One row per Effect in the run's blob (ADR-0007,
  ADR-0065): an `intent` row saved at the write, with the snapshot that holds the Effect, before the request leaves; a
  `settled` row with the output, saved at the write just before the transition it drives and kept by the save that
  carries that transition, so a restart that loses the transition's save still delivers the output and runs nothing. On
  restore: settled → the output is delivered; no row → nothing was sent, so it starts; intent → per kind. A `command` in
  the Sandbox re-attaches to the exec by id, or settles `unknown` when the Harness no longer knows it (it restarted); it
  is never run again by jr2: it runs the Agent's code, which may spend a Stand-in. A cut is the exception: it runs the
  kit's program and is marked idempotent, so a restore or a Harness restart sends it again with the same id. A `push`
  intent row names its Workspace and, once the Effector's first answer names it, the pinned commit: a restore asks the
  Effector for the id and follows it, and when the Effector no longer holds it the push is sent again with only that
  commit — never the Agent's tip now — because its run is a function of the commit and its credential, what the intent
  row records; with no commit recorded it settles `unknown`. A `command` in a Command pod starts at most one time. Its
  intent row names its Workspace and, once the first answer names it, its commit: a restore asks the Effector for the id
  and follows it, and when the Effector no longer holds it the command settles `unknown`, and the next state decides.
  `idempotent: true` on it is the author's claim that it is safe to run again, and jr2 then starts it again after a
  loss, in a new Command pod. The mark needs a command whose bytes are fixed: it has no clone of a branch's tip, and
  each `from` file names an expected sha256. A command has no such clone with `pin: true`, with `worktree: false`, or
  with `files` and no `pin`, where the pod holds only the files. On each other command, one in the Sandbox included, the
  mark is refused when the Machine loads; it is not ignored. ADR-0090 has the rule of a Script and of a Query. An `http`
  or `mcp` intent row names its placement — the Instance Effector, or the Workspace of a file-body `http`: the Effect
  asks that Effector for its id and follows it; when the Effector does not hold it, it is sent again only when the
  author marked it `idempotent`, and any other settles `unknown`. Retry is the author's choice — a route back into the
  state, or `idempotent` for a call that carries its own idempotency key or only reads, and for a command that is safe
  to run again. No row of an Effect of a state is dropped: each settled or aborted row keeps the Effect's id, kind and
  outcome for the run's life, the record of what the run's Effects did. A Gate's look reads for the life of its Gate,
  and no restore reads the row of its read (ADR-0011), so jr2 keeps the rows of the newest 20 ended reads of each look
  and drops the older ones. The status of the run shows, behind `read` (ADR-0014), each Effect that runs and the newest
  50 that ended, with the Machine that invokes it, its outcome and no output. The reads of a look are not there, and the
  Scripts and the Queries have a list of their own (ADR-0090). A settled row's output tail is dropped once the save that
  carries its transition is on disk; the full stream went to the feed, but not with `tail: 0`. The row drops its `value`
  by the same rule: a Script, a Query and an Effect with an `output` schema each give one, of at most 1 MiB. An `http`
  response's body and headers are its tail: the row keeps the outcome, the status, the content type and the size, and
  the settled line on the feed carries the whole response, or the `value` in its place for an Effect with an `output`
  schema. The body that a schema refused is kept nowhere: the `invalid` output has the schema's reason. A `push` row
  keeps its Repo Slot, its branch, its published commit, its source, its `squashed` and its sync's answer whole — every
  later push of its Workspace and (slot, branch) sends them as one of its pairs, and the newest push's sync, when it did
  not finish, runs again — and drops git's words; it drops its bundle once its sync answered `synced`, `already` or
  `skipped`, and keeps it while the sync is `busy` or `not-synced` only as long as it is the newest push of its (slot,
  branch) that published, because the sync that runs again moves the branch from it and only the newest push's sync runs
  again. Once a newer push of that key published, the older row's bundle goes at the next save: one bundle per (slot,
  branch) at most. A cut's `ready` row keeps its Repo Slot, its path, its branch and its head whole, because a later
  Effect reads them: a push its branch, and a cut at a Handoff its head
  ([ADR-0080](0080-a-nested-workspace-takes-a-handoff-at-its-cut.md)). So an Effect in a loop grows the ledger by one
  short row per pass, never by its tails or its values. One exception, bounded by one pick: while a pick is outstanding,
  its hold keeps the `chain` whole, tails and values included, because an `answer` action may read it after a restore; a
  loop below the Agent's state then grows the hold by one tail or one value per pass. The hold drops its chain when the
  pick is answered.
- **A start is sent once where it may have arrived.** A Harness runs one id once only within its own process; a
  restarted Harness knows no id. So the Orchestrator sends a start again only when it certainly never left (the
  connection was refused, the name did not resolve). Any other failure — a reset, a 5xx, no answer — may follow a start
  the Harness ran: the Orchestrator reads the exec by id instead, follows it when the Harness knows it, and settles
  `unknown` when it does not. It then sends a kill for that id, which keeps a start still on the wire from running. An
  `http` start follows the same rule toward its Effector: one that was never reached, or that answered that it is
  stopping (it starts nothing then), is sent again (ADR-0068); any other failure asks the Effector for the id first, and
  the restore rule above decides when it does not hold it. An Effector that stops answering for an Effect it was
  followed on, gone or restarted, is the same case.
- **D1: an Effect is stopped when its state exits.** A `command` in the Sandbox: the exec's group is killed. The kill is
  sent again until the Harness keeps it, for at most the command's timeout (past it the Harness's own timer has ended
  the group); a kill that never reaches it is said on the feed. A fast exit can send the kill while the start is still
  on the wire: the Harness keeps a kill of an id it does not know, and the start that arrives after it runs nothing. A
  `command` in a Command pod: when its actor stops before its process ends — the state exits, or the run is cancelled —
  the Orchestrator sends one `DELETE /effects/<id>` on the Effect's own path to its Effector, signed like every Effector
  request (ADR-0068), so nothing in a Sandbox can send it. The Effector has the guest agent of the Command pod send
  SIGTERM to the command's process group, wait 5 s, then send SIGKILL, and the pod goes with its Command object, so no
  process the command started outlives it; the Effect settles `killed` with the signal the stop sent last — SIGTERM, or
  SIGKILL past the wait — as a command in the Sandbox does, or, when the program caught SIGTERM and exited with a code
  that is not 0, `exited` with that code. A stop that comes before the program starts — while its Command pod starts, or
  while its pinned commit is checked out — signals nothing: the Effect settles `unknown`, "its state exited before the
  command started; it did not run". What the DELETE answers is said on the feed after the abort's line: "its Effector
  stopped it: exited with SIGTERM"; "its Effector stopped it:" and the Effector's reason, for one that did not run; the
  outcome it had already ended with; that the Effector had not settled it when the stop answered, outcome unknown; that
  the Effector did not hold the Effect, so a start still on the way runs nothing; or that the stop did not reach the
  Effector and the command may run until its timeout. A run that has ended (a cancel, a final state) has no feed: the
  line goes to the Orchestrator's log, as does a kill that never reached a Harness. The state goes on before the
  programs ended, so the `aborted` row of a command and of a Script (ADR-0090) says where its programs are until their
  end is done. When the Orchestrator ends in that time, the restore of the run ends them: it sends the kill or the stop
  again, for at most 60 seconds, and then the row says it no more, also when nothing answered. For a Script with no
  `pin` it also ends the function in the script pod, which stays for the next Scripts of the Workspace. When jr2 deleted
  the Sandbox, the row says it no more: the programs went with the Sandbox. A run that has ended is not restored: its
  Sandbox goes, and in a Sandbox that is kept the programs have their own timeout. The abort goes to the ledger
  (`aborted`, saved with the transition that exited the state — a cancel's final save carries it) and the feed, "outcome
  unknown"; the Machine does not get it — the state that asked has left. An `http` Effect has no stop route: its state's
  exit stops the polling, and the abort goes to the ledger and the feed the same way, "the Effector may still send it;
  outcome unknown". The Effector finishes the call, and the Orchestrator has it drop the outcome then
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). A file-body `http` and a
  `push` have none either: each is one request that ends on its own, and one a state exit cut runs on in the Effector to
  its end; the abort says "the Effector may still run it; outcome unknown". Two stops are not exits: the host parking
  the run (`hostStopping`, ADR-0024) and an Orchestrator shutdown (it stops no actor). Neither stops a command; the
  Effect then re-attaches on restore, or settles `unknown`. There is no "finally": cleanup is a state.
- **Must-finish is a pattern.** An Effect that must not be cut goes in its own state, whose only exit is its `onDone`,
  and that state handles the ancestor's events itself.
- **No fire-and-forget form.** Two patterns keep D1: an Effect in its own state; or a second invoke with no `onDone`
  beside the state's work — it fires on state entry, a fast exit can cut it, and below an Agent's state it holds Rest
  until it settles. `spawnChild` is not used for an Effect: it is not stopped on exit, it runs again on restore, and it
  is orphaned after a final state — each breaks D1 or the ledger. A `dispatch` without `wait` is not the exception it
  looks like: the Effect is the START, which settles when the run is accepted; the run it started is a run of its own,
  not the Effect's child, and D1 never reached it (ADR-0071).
- **Rest counts an Effect like any child.** A running Effect below an Agent's state holds the Agent's pick (ADR-0024); a
  settled Effect with no `onDone` is Rest. An Effect is not a long-lived invoke, and the load walk does not warn on one.
- **The load walk checks what a pick hands an Effect** (ADR-0015): a pick param nothing reads — per state, so any invoke
  of the state may read it, a second invoke beside the Effect included (with `fromPick`, one that is no key of the
  Effect's input and that `fill` does not read; a guard on the entering transition and an `assign` count as reads; a
  pick enters what an eventless `always` moves on to; across an `after`, only a guard or `assign` before the timer reads
  it; a Gate's event is no pick and is not checked) and a `fill` that overwrites a param are refused; code the probe
  cannot or does not run — a mapper that throws in it, an action other than an `assign` — and a pick that targets a
  history state that may enter an Effect's state are a warning; a state below an Agent's state that invokes something
  and that nothing enters is refused; and an `answer` on an entry or an exit below no Agent's state, which shapes no
  pick, is a warning that names the Agent states it could be moved under. An Open argv's slots are unknown when the
  Machine is built, so every param counts as read by it then; `customize()` runs the pick-param check again when it
  binds the argv, refuses there a param the bound argv does not read, and gives the bound Machine the warnings the walk
  gives for that argv (ADR-0054).

- **The load walk refuses an Effect's `onDone` with no unguarded last arm.** A type cannot see a missing arm, and with
  no match a run stays in that state and shows no fault.

## Considered options

- **Run every command in a Command pod.** Rejected: a command with no secret, no `pin` and no `files` runs the
  Workspace's own code on the live Worktree, with the Sandbox Image's tools, and gains nothing from a pod of its own. A
  command that names a secret needs one, because a tool that signs with its credential (`terraform apply`, `aws` with
  SigV4) cannot be given a Stand-in (ADR-0059).
- **A `placement:` key on a command.** Rejected: a secret, a `pin` or `files` is the placement, and a key could disagree
  with it.
- **Secrets in `env`, beside the plain values.** Rejected: a real secret that an author writes there as a plain string
  is not a `secret()`, so it places nothing, and the command runs with it in the Sandbox.
- **A trailer on each signed commit naming its source.** Rejected: forges show it, and the map must be read off every
  published commit or an unsigned one leaks; ancestry, the sync and the read-only fallback need no stored map.
- **Take a command as a shell string.** Rejected: an Agent's param in a string is a shell injection.
- **Repeat a command whose outcome is unknown.** Rejected for a command in the Sandbox: it may have acted (a push from a
  script, a spent Stand-in), and its run is the live Worktree's, which no row records. The Machine gets `unknown` and
  decides.
- **Send a command in a Command pod again, with only its pinned commit, when its Effector lost it.** Rejected: its run
  is a function of (commit, argv, secrets), which is true of its inputs and not of its effect. A second `npm publish` or
  a second migration acts again outside. The author alone knows that a second run is safe, and says so with
  `idempotent: true`.
- **The Effector sends the sync's bundle to the guest agent itself.** Rejected: the Effector only reads its Sandbox, and
  the ledger keeps the bundle for a sync that must run again, so the bundle rides the Orchestrator's one call to the
  Harness.
- **Tell the Agent to rebase onto the published commits.** Rejected: measured on a real repository, a rebase repair
  loses a reworded message, drops a re-applied commit, and duplicates empty commits and merges.
- **A fire-and-forget Effect (`spawnChild`, or a flag).** Rejected for the reasons above; nothing the Machine starts may
  outlive the state that asked for it.
- **An `upload()` kind beside `http({ body: file() })`.** Rejected: two spellings of one Effect, and a kind that, not a
  body, decided the placement. One kind, `http`, whatever its body.

## Consequences

- A command a Harness restart cut settles `unknown`; the stream before the restart is on the feed, but not with
  `tail: 0`.
- An Orchestrator restart mid-command gives one run: the restored Effect reads the exec from its current end and settles
  with its output. In a Command pod its stream goes on where the Orchestrator before it was (ADR-0068).
- An `http` call an Orchestrator restart caught in flight gives one send: the restored Effect finds it on its Effector.
  One the Effector lost gives `unknown`, or a second send when it is `idempotent`.
- A push the Orchestrator restart caught in flight gives one push of the pinned commit; one the Effector lost is pushed
  again with that commit alone. A command in a Command pod that the Effector lost gives `unknown`, or a second run when
  it is `idempotent` and its bytes are fixed.
- A squash push sent again takes as its own only a remote tip that jr2's squash committer could have made: another
  writer's copy of the squash is `rejected`, never synced. The committer name and email are text anyone can write, so an
  unsigned squash's own commit is told from a copy by its content and that text alone; a signed one's also by a
  signature that only the slot's key makes.
- A state exit stops a command in a Command pod where it runs, and not a file-body `http` or a `push`: the Effector's
  stop route is the command's alone (ADR-0068), so for those two D1 holds for the Machine — it does not get the output —
  and not for the outside world. The stop is sent once, at the exit, and one time more by a restore when the
  Orchestrator ended before it was done: a DELETE that reaches the Effector before the command's start (a fast exit
  while the start is still on the wire) is kept there, and the start that arrives after it runs nothing (ADR-0068), as a
  Harness keeps a kill.
- The Orchestrator reaches the Effector of a Sandbox's Custodian at the Custodian's address, as it reaches the Harness
  beside it ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). The Custodian's policy admits the
  Orchestrator alone to those two ports, and the Effector's check of the signature is the second control (ADR-0058,
  ADR-0068). The Effector is a container of its own, so a restore can ask it for an Effect while the Harness beside it
  restarts.
- The `@kind` tier pushes to a remote of its own: the seed's sshd serves a push remote, and the tier's scenarios push
  signed over ssh and verify the published commit with the signing key as the one allowed signer, read the Agent's
  branch and Worktree after the sync, and push again after the Agent amended the pushed commit (`diverged`). A token
  push over https has no remote there. Its scenarios of a command with a secret read the secret from env and from its
  file, scrubbed, say `dirty` over an uncommitted edit, show that the pod holds no other secret, and show the pod of a
  command whose state exited gone.
