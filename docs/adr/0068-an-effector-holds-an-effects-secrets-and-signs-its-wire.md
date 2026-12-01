# An Effector holds an Effect's secrets and signs its wire

An Effect that holds a secret cannot run where the Agent executes code: the Agent could read the secret, or spend it on
another host. A Held secret ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)) cannot do
it either, because the Agent can spend it through the Custodian. And the Orchestrator holds no Effect secret in its
process or its env: it runs every Machine's code, and a secret it held would be one fault away from all of them. So jr2
runs such an Effect in a container of its own, the **Effector**, where the Agent executes nothing and the Orchestrator
only asks. Its Role reads no Secret either: it may create and patch one, never get or list one (see Consequences).

## Decision

- **What an Effector is for.** It holds the secrets that the Orchestrator must not hold, and it makes every call that
  jr2 makes to the outside for a Machine or a Hook: every `http` and `mcp` Effect runs in an Effector
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)), and the
  Orchestrator's one call out of the Instance is the fetch of a JWT issuer's public keys (and of its discovery document,
  which names where the keys are), which spends no secret
  ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)). It serves two clients: a
  Machine's Effects, in both placements, and the Orchestrator's Hook door, in the Instance Effector only, which uses two
  operations: the `mac` check and one `http` call (below). It knows no Hook kind and no service. The reason above holds
  for both clients, and a Hook's secret adds one: it can forge a delivery that answers a Gate.
- **One static Go binary, `effector`.** A top-level Go module, `effector/`, beside `operator/`: the same toolchain and
  lint, `make test` and `make lint`, the standard library only. Go because the Effector is the trust boundary, and the
  safe file opener (`os.Root`, `openat2`) is Go's. It is configured by its env, which names where its own mount holds
  things and never a value: `JR2_EFFECTOR_PORT` (default 8082), `JR2_EFFECTOR_KEY`, `JR2_EFFECTOR_CONFIG`,
  `JR2_EFFECTOR_SECRETS`, `JR2_CA_FILE`, `JR2_EFFECTOR_DRAIN_SECONDS`, `POD_NAME`, `POD_IP` (its own address: the
  Instance Effector's pod address, or a Sandbox Effector's address on its Fence), `NODE_NAME`.
- **The binary rides `/opt/jr2`; no Effector image is published.** The `jr2-harness` image builds it in a Go stage and
  carries it at `/opt/jr2/bin/effector`, beside `rg` and `jr2-upload-pack`
  ([ADR-0037](0037-an-instance-builds-its-sandbox-images-jr2-injects-the-harness.md)). A container becomes an Effector
  by running it as its command, so the image around it is whatever that container runs: the tools are the author's, the
  trust boundary is jr2's binary. The Instance Effector runs the `jr2-harness` Kit image itself — it carries the binary,
  it is already pulled, and `http` needs no tool. The Sandbox Effector runs the author's image: the Sandbox Image by
  default, or the image a `workspace()` names as `effector: { image }`, for the tools and credentials an author keeps
  out of the Agent's image. Rejected: a published `jr2-effector` tool image (git, ssh, gpg) — author-built images would
  deprecate it, as `jr2-adapter` was.
- **What a push owes the author's image.** ADR-0037's floor holds `git`; the rest is per push form, and `jr2 up` reads
  the Effector's image it built — files off a container it creates and never starts, and the `USER` it already records —
  or, for the stock Harness image (the fallback Sandbox Image, when the Workspace names no image and the instance has no
  `images/default`), knows what the kit built into it: `git` alone, and `USER 1000`, which its passwd holds. It refuses,
  with the fix for the case found, an image that lacks what a form the Workspace holds needs. Each program must be in
  `/usr/local/bin`, `/usr/bin` or `/bin`, where the Effector looks:
  - ssh transport (`ssh://`, `git@`): `ssh`, and a passwd entry for the uid the Effector runs as — the image's `USER` by
    name or number, else 1000. OpenSSH's client calls `getpwuid(getuid())` before any option and exits "No user exists
    for uid N" without one. The fix named is a `USER` line naming a user the image holds, or
    `adduser -D -u <uid> <name>` for a numeric or absent `USER`;
  - ssh signing (`sign: { sshKey }`): `ssh-keygen` (`-Y sign` does no passwd lookup);
  - GPG signing (`sign: { gpgKey }`): `gpg` and `gpg-agent`, and no `gpgconf`: the agent makes its socket before its
    launcher exits, so the launcher's exit 0 is its readiness, and the push stops it with a signal;
  - a token over https: nothing beyond `git` — the helper is the Effector's own binary.

  `http` — a Worktree file body included — and the credentialed command owe nothing: the first is Go, the last is the
  author's argv. In the stock Harness image only a token over https passes; for the others the fix named is an image of
  the author's that holds the program — an `images/default` Sandbox Image, the `workspace()`'s image, or its
  `effector: { image }`. A form `jr2 up` cannot see — a slot the run or a `customize()` binds — is not checked, nor an
  author's image `jr2 up` did not build (a registry ref), whose `USER` it does not read either. Rejected: a mounted
  passwd file, `nss_wrapper`, an `LD_PRELOAD` shim — jr2 taking an opinion on the author's image, against ADR-0037's
  zero-opinion seat. A push keeps ssh's own stderr apart from git's and names ssh's last line in its reason
  (`the remote could not be reached: ssh: …`), with both in the detail: git's own words for an ssh failure name no
  cause.

- **Two placements, one binary.** The Instance Effector runs `http` with no Worktree file, `mcp`
  ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)), and
  `dispatch` toward another Orchestrator ([ADR-0071](0071-a-run-starts-a-run-through-a-dispatch-effect.md)), the other
  Orchestrator's Caller token being an Effect secret it holds. It also serves the Hook door (below). A Sandbox Effector
  — the binary with `JR2_EFFECTOR_WORK` set, a read-only view of the Agent's `/work` — runs an `http` whose body is a
  Worktree file, `push` and a credentialed `command` (ADR-0067); the Instance Effector refuses the last two, and a file
  body, as a defect, and a Sandbox Effector refuses a `dispatch` and an `mcp` Effect. Under Repo Slots each of the three
  needs a cut's settled row in the run's ledger, because a path alone does not name the target of a credential: the
  Orchestrator reads the row before it starts the Effect, and with no row it sends nothing and settles the kind's own
  outcome ([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)). Its env names where its mount
  holds the rest: `JR2_EFFECTOR_REPOS` (the node's Repo caches, read-only), `JR2_EFFECTOR_GIT` (the push credentials:
  one directory per `git.credentials` entry the Sandbox's pushes spend, the entry's own Secret as the Orchestrator
  projects it in the pod template — `entry.json`, what the entry is; `identity` and `known_hosts` for an ssh key;
  `password` for a token, which holds its Stand-in, because the Custodian holds the token (below); `sign.identity` or
  `sign.private.asc` for the signing key; see the Sandbox Effector's objects below), `JR2_EFFECTOR_SCRATCH` (its own
  writable scratch). What jr2 guarantees is stated per kind: for `push` and a file body, git never takes config or hooks
  from the Agent's repository and no program the Agent's files name runs — the clean-repository procedure of ADR-0067
  and the opener below. jr2's own programs (`git`, `ssh`, `ssh-keygen`, `gpg`, `gpg-agent`) run by an absolute path
  found in one fixed PATH, `/usr/local/bin:/usr/bin:/bin`, never by the PATH the image set: an image that puts a
  directory of its own first does not choose which `git` runs. For a credentialed `command` the Agent's files are the
  author's choice to run, and the claims are the next bullet's.
- **The Instance Effector serves the Hook door with two operations, and the Orchestrator never holds a Hook's secret.**
  A Hook with a `mac` verifier
  ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)) names its secret as an
  Effect names one, and the secret is placed in the Instance Effector alone.
  - **The `mac` check.** The Orchestrator sends, on the signed wire (below), the bytes to check, the signature, the
    secret's name and the algorithm. The Hook's kind gives the bytes, and the door makes every check that needs no
    secret itself, so the Effector reads no header and no timestamp. The Effector computes an HMAC over the bytes with
    that secret, compares it with the signature in constant time, and answers only "match" or "no match". It returns no
    secret and no digest of one.
  - **One `http` call**: a Hook kind's follow-up, such as the reply to a Slack click, which the door posts to the
    click's `response_url` ([ADR-0011](0011-workflow-defined-events.md)). It is the `http` kind on the same wire, with
    no secret, to a host that the Hook's kind declares, which `jr2 up` writes into `effector.json` for each Hook of that
    kind, and it is sent once. It has no slot, no ledger row and no run.

  `jr2 up` converges the Instance Effector when a Hook has a `mac` verifier or its kind declares a follow-up host, as it
  does when an Effect is placed there. The `token` and `ed25519` verifiers run in the Orchestrator: a digest and a
  public key cannot sign anything, so they need no Effector, but a follow-up of their kind goes through it. The check is
  `POST /mac`, beside the Effects' routes and never an Effect: it has no id, starts nothing and is answered at once, and
  a secret the Effector does not hold is a defect (400), as an Effect's is. A Sandbox Effector does not serve the route.

- **A credentialed `command`'s child is confined with Landlock.** The child runs as the Effector's own uid in the
  Effector's container, where the placement key, every placed secret or its Stand-in, and the push and signing keys are
  files that uid can read, and its program is often the Agent's code (`npm run deploy`, `make`, `./scripts/release.sh`,
  a tool's plugins). Unconfined, it could print a secret in a form the scrubber does not know, or sign a start on
  loopback with the key. So the Effector does not exec argv itself. It runs its own binary as the confiner, under the
  Effect's keeper (rule 1 of "One child cannot reach another", below), `effector confine <rules> -- <path> <argv...>`,
  which sets `PR_SET_NO_NEW_PRIVS`, makes a Landlock ruleset, adds one rule per allowed path, calls
  `landlock_restrict_self`, and only then `execve(argv)`: three raw syscalls (444, 445, 446, the same on amd64 and
  arm64), the standard library only. The thread is locked from the probe to the `execve`, so the domain is the one
  `execve` keeps. Landlock is an allow-list the kernel enforces and every descendant inherits, and a confined process
  cannot ptrace a process outside its domain, so `/proc/<effector>/mem` and `/proc/<effector>/environ` are closed too.
  The ruleset handles every filesystem right of ABI 1, `REFER` (ABI 2) and `TRUNCATE` (ABI 3). At ABI 6 it also sets the
  scopes of abstract Unix sockets and of signals: the child cannot connect to an abstract socket that a process outside
  its domain made, or signal such a process. It allows: read and execute on the image's system paths — every top-level
  directory the image holds that is not a denied name, whole, so the rules follow the image and break on no layout (the
  usual `/usr`, `/bin`, `/etc`, `/opt`, and a tool tree of the image's own such as `/google-cloud-sdk` or `/nix` alike;
  a link such as `/lib -> usr/lib` gets no rule, and works through the rule on what it names, because the kernel checks
  the path that a link resolves to; the confiner opens each rule's path with no link on it, and refuses to start when
  one is there); read and write on the devices (`/dev/null`, `/dev/zero`, `/dev/full`, `/dev/random`, `/dev/urandom`,
  `/dev/tty`) and the Effect's own scratch, one per Effect (the checkout, `$HOME` and `$TMPDIR`); read on each secret
  file the command names, by `secret("x")` and `.path` alike. The denied names — the kernel and process
  pseudo-filesystems (`/proc`, `/sys`, the rest of `/dev`), the runtime tree where jr2 mounts the Effector's own files
  (`/run`, the key and config under `/run/jr2/effector`), and the volatile and per-user trees that hold no tool an image
  ships (`/home`, `/root`, `/var`, `/srv`, `/mnt`, `/media`, `/lost+found`) — are denied, and so is every path named in
  the Effector's own deny list: the secrets the command does not name, the push credentials (`@git`), the Worktree
  (`/work`), the node caches (`/repos`), the rest of its scratch (another Effect's, and a push's copied keys). Every jr2
  mount in the Effector's container that holds a secret or the Agent's files is under a denied name (`/run`: the key,
  the config, the secrets, `@git`) or in that deny list (`/work`, `/repos`, the scratch). The two others hold only
  public data and the child may read them: the runtime volume at `/opt/jr2`, which holds the programs jr2 ships, and the
  instance's caBundle ConfigMap at `/etc/jr2/effector-ca` (ADR-0020). So a jr2 mount that holds a secret goes under
  `/run/jr2`; one under `/etc`, `/opt` or a new top-level name is readable by the child. A top-level directory that
  holds one of the Effector's own paths is allowed one level down at a time around it, so a mount placed inside one
  stays denied. Network is not restricted. Any failure before `execve` ends the confiner with exit 126 and its reason on
  stderr: nothing runs unconfined. The design needs ABI 3, the minimum of jr2 (ADR-0077); measured from a hardened
  non-root pod (every capability dropped, `RuntimeDefault` seccomp): kind on WSL2 6.6 — ABI 3; the home cluster's arm64
  nodes (6.8) — ABI 4; spark (6.11, arm64) — ABI 5. Landlock is a requirement of jr2
  ([ADR-0077](0077-jr2-requires-landlock-in-the-kernel-that-runs-workspace-code.md)). The confiner is shared: the
  Harness runs each process it starts in `/work` through the same program, with its own rules
  ([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)).
- **One child cannot reach another.** Three rules, in the Effector:
  1. **The subreaper.** The Effector sets `PR_SET_CHILD_SUBREAPER` when it starts, so a descendant whose parent ends is
     reparented to the Effector, never to the container's init. Every child an Effect starts runs in its own session and
     process group (`setsid`), registered with that Effect: a descendant can then move only to a new group, or to
     another group of its child's session, never into the Effector's own. When the Effect settles, its groups are killed
     (`kill(-pgid, SIGKILL)`), then the Effector scans `/proc` for processes whose parent is the Effector and whose
     group belongs to no live Effect, kills and reaps them, and repeats until none remain. An Effect is settled only
     after that loop, so a descendant that called `setsid` or double-forked is dead once its Effect's outcome exists. A
     descendant the Effector adopts belongs to no live Effect, because an Effect whose program can start a daemon — a
     credentialed command, whose program is the author's or the Agent's code — runs under a keeper of its own
     (`effector keep`), between the Effector and the confiner. The keeper sets `PR_SET_CHILD_SUBREAPER`, starts the
     confiner in the keeper's own process group and waits; it runs unconfined, outside the child's Landlock domain. A
     descendant that leaves the group while its Effect is live (an `ssh-agent` from `eval $(ssh-agent)`, any daemon) is
     then the keeper's, never the Effector's, and the settle of another Effect beside it does not see it. When the child
     ends, the keeper kills and reaps every process it is the parent of, until none remains, and then reports the
     child's own end (its exit code, or the signal that killed it) on a pipe of its own, which the child does not hold.
     When the keeper is killed (the Effect's timeout, a stop), what it held is the Effector's, and its own Effect's
     settle ends it. A descendant that keeps the command's output open does not hold the outcome: one second after the
     top process ends, the output is closed. jr2's own kinds start no daemon that leaves its group (the push's
     `gpg-agent` keeps its group, rule 2), so they need no keeper. The child shares the keeper's uid, so it can kill its
     own keeper, as it can the Effector (the residual under Consequences): its daemon is then the Effector's, and the
     settle of another Effect can end it — a fault of its own run, not a leak.
  2. **Two classes, one lock per Sandbox Effector.** `gpg` is a push that signs with `sign.gpgKey`; `command` is a
     credentialed command. Effects of one class run together (commands with commands, GPG pushes with GPG pushes: both
     are jr2's code); a `gpg` Effect waits while any `command` Effect is live, and a `command` waits while any `gpg`
     Effect is live. "Live" ends after rule 1's loop, so no descendant of a command exists when a `gpg-agent` starts.
     The push starts its `gpg-agent` itself (`--daemon --no-detach`: it forks once and keeps the push's process group)
     and runs `gpg` with `--no-autostart`, so no agent detaches behind it; the agent is ready when its launcher exits 0.
     At its end the push sends SIGTERM to the agent's process group, then SIGKILL if it still runs after a while, and
     waits for it to exit before it releases the class. A waiter has its Effect's own timeout, which the wait counts
     against: past it, it settles as a timed-out Effect of its kind — a command `timeout`, a push `rejected` at stage
     `sign` — and never runs late. Why: Landlock governs files, not `connect()`, and a confined child can list the pod's
     Unix sockets (`ss -xl` over netlink `sock_diag`, which Landlock does not restrict either), so a credentialed
     command's child alive beside a `gpg-agent` that holds the signing key could sign without reading the key. The two
     never overlap. An `http` (a file body included), an ssh-signed push and a token push hold no class: they start no
     agent and serve no socket (the ssh key is a file the ruleset denies; the clean repository clears `SSH_AUTH_SOCK`).
     The lock is in the Effector's process: restore and an Orchestrator restart are untouched, and an Effector restart
     kills every child.
  3. **A private TMPDIR.** Each credentialed child gets `TMPDIR` set to a directory of its Effect's own scratch, which
     goes when the outcome is read, and `/tmp` is not in the ruleset: a child neither reads nor writes it, so what one
     child writes no other child reads.
- **Fail-closed at `jr2 up` and at the pod.** Landlock is a requirement of jr2 (ADR-0077): `jr2 up` refuses to converge
  while a Sandbox node lacks it, as the Repo cache agent on that node reports, and a Sandbox Effector probes it when it
  starts (`landlock_create_ruleset` with `LANDLOCK_CREATE_RULESET_VERSION`), whatever its Workspace holds. The Instance
  Effector confines nothing and does not probe. When the probe fails, the Sandbox Effector does not become ready: it
  ends, and its termination message — written to `/dev/termination-log`, the container's `FallbackToLogsOnError` the
  fallback — says `landlock: unavailable on node <node> (<why>)`, with the node from the downward API (`NODE_NAME`). The
  Orchestrator reads the Sandbox Effector container's restarts and last end from its Pod watch
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)), and the provision fails on an Effector that ended before
  the pod was Ready, in those words, before any Turn. The pod's probe is the backstop for a node that joins after the
  converge. A Node's `kernelVersion` does not say whether `landlock` is in its LSM list, so only a probe on the node can
  tell.
- **The wire.** `POST /effects/<id>` starts an Effect and answers at once (202, `state: running`). A second `POST` with
  the same id starts nothing and attaches (200). The answer to a `push` start names the commit it runs against
  (`pinned`), read before the answer, so the Orchestrator writes it to the ledger's intent row. `GET /effects/<id>`
  long-polls: it holds up to 25 s and answers `running`, or `settled` with the output. `DELETE /effects/<id>` stops a
  credentialed command whose state exited, or whose run was cancelled (ADR-0067): the Effector sends SIGTERM to the
  command's process group, waits 5 s, sends SIGKILL, and runs rule 1's settle loop above; the command's keeper catches
  SIGTERM and waits on, so the child's own end is still read. The outcome is `exited` with `signal`, the one the stop
  sent last, and `code` when the program caught SIGTERM and exited with one; an `exited` with neither is malformed. A
  command stopped before its program started (it waited for the lock of rule 2, or its pin was being checked out) is
  `unknown`, with the reason that it did not run: nothing was signalled. It answers as a poll does, the outcome once
  settled, and that outcome counts as read. The route is the command's and a dispatch's wait's (ADR-0071): a DELETE of a
  dispatch ends its poll of the callee's door and never touches the run it started. A `push` and an `http` Effect are
  one request each and end on their own, so a DELETE on one answers 405 as an unknown method does. A DELETE of an Effect
  the replica does not hold answers 404 with `state: unknown`, as a poll does, and the replica keeps the stop: a fast
  exit can send it while the command's start is still on the wire, and a command start with that id that arrives after
  it runs nothing — it attaches to the kept stop, settled `unknown` with the reason that it did not run; a `push` or an
  `http` start with that id drops the kept stop and runs, since the stop route is not theirs; a `dispatch` start with
  that id drops it and runs with no wait, since its stop is of the wait alone and the start may be the one the door
  takes. A `running` state names the run a dispatch started as soon as the door answers (`run`), so the Orchestrator's
  ledger names the callee while the wait runs. The replica keeps such a stop for twice the signing window at least, past
  which a start signed before it is refused by its time. A DELETE is verified like every request: an unsigned one gets
  401 and stops nothing, so no process in the Harness container can stop a command. A malformed request starts nothing
  and gets 400 with the reason; a request that names a secret the Effector does not hold is malformed. `/healthz` is the
  kubelet's readiness probe, unsigned, and says only whether the replica takes new Effects; a Sandbox Effector's probe
  is an exec probe, which asks it from inside the container
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). A replica reads at most 4 MiB of a request; it
  cannot verify a longer one, so it refuses it as unsigned. The Orchestrator never sends one: a start whose body is
  longer settles with nothing sent and no intent row, as its kind's own outcome (ADR-0067) — an `http` `refused`, a
  `push` `rejected` at stage `start`, a credentialed `command` `exited` 127 — because a body built from context or a
  pick's param can reach the bound.
- **The Orchestrator holds no git credential and no Effect secret.** `jr2 up` declares and writes every Secret that
  holds a git credential or an Effect secret: the placements' (`jr2-instance-effector`, `jr2-effector-<pod>`) and, for
  each `git.credentials` entry, its clone Secret (`jr2-git-<hash>`, Flux's `username`/`password`, the token from `.env`)
  and its push Secret (`jr2-git-push-<hash>`, ADR-0051). The Orchestrator matches, names and renders: it matches a url
  against `git.credentials` and names the entry's Secret — a Repo CR's `secretRef`, from `git-clone.json`; the projected
  push Secret of a Sandbox CR's pod template, from `git-push.json` — and renders a pod's files at provision. No git
  token, no push key, no commit-signing key and no Effect secret is in its process, its env or its own Secret. What it
  does hold is jr2's own: its Secret `jr2-instance` (its env) carries the signing key, the Instance token and the
  Instance Harness's token (ADR-0013, ADR-0058), and from the signing key it derives, at provision, each Sandbox's token
  and each Sandbox Effector's per-pod key, which it writes into that Sandbox's own slot Secret `jr2-custodian-slot-<i>`
  (ADR-0084) and `<sandbox>-effector` (below; the Role section). A trusted jr2 component beside the Agent spends: the
  operator's cache agent for a fetch (ADR-0051, ADR-0053: at provision and on a pod's `git fetch`), the Sandbox Effector
  for a push, a file-body `http` and a credentialed command, on a pick. The Agent's container holds nothing on either
  side. A clone is not an Effect: nothing in the Machine picks it, and the cache is per node, made before the pod
  exists, so the cache agent stays its spender. A rotated token reaches the cache at the next `jr2 up`. A bearer, Basic
  or header secret of a file-body `http` is spent through the Custodian, which holds its value (below).
- **Hand-written types, and golden fixtures.** There is no code generator. The types are Go structs in
  `effector/internal/wire` and zod schemas in `@jr2/orchestrator`, the one definition each TypeScript type is inferred
  from. Go decodes with unknown fields disallowed. The golden fixtures in `effector/testdata/wire/` keep the two equal:
  one JSON file per request shape (`request.*`), per answer and outcome (`response.*`), per shape its decoder must
  refuse (`reject.*`), the two signatures (`signature.*`), and the `mac` check's request, answers and refusals
  (`mac.*`). Go decodes each request and encodes each response; the TypeScript tests read the same files by a relative
  path, encode the requests and decode the responses.
- **Signed requests and signed answers, and no bearer.** The key is the placement's,
  `HMAC(signing key, "effector:" + placement)`, as ADR-0058 derives the Harness bearer: the Orchestrator stores nothing.
  The Effector reads it from a file in its own mount. A request carries `X-Jr2-Time` (Unix milliseconds), `X-Jr2-Nonce`,
  and `X-Jr2-Signature`: base64url HMAC-SHA256 over `jr2-effector-request`, the method, the address the request is sent
  to (the replica's address and port: the Instance Effector's pod address, or a Sandbox Effector's address on its
  Fence), the path, the time, the nonce and the hex sha-256 of the body, one per line. The address is signed and not
  sent: the Effector verifies with its own. An answer carries an HMAC over `jr2-effector-response`, its status, the
  request's method, path and nonce, and the sha-256 of its body. So an answer is bound to the one request it answers.
  The Effector refuses a request with no signature, a wrong one (one signed for another replica's address is one), a
  time before its process started or more than 5 minutes from its clock, or a nonce it saw inside that window: 401, an
  empty body, no signature, before any route is read. A replica keeps the nonces it saw in its process memory; the
  address and the start time cover what that memory cannot. So a start sent again — to another replica of the placement
  (a rollout runs two), or to the same replica after its process restarted — starts nothing. A refused caller learns
  nothing, not even whether an Effect exists. Reason: a process that takes the Effector's port while the Effector is
  down learns no secret from a request and can forge neither a request nor an answer. It can read a request's input,
  which is not secret, and it can make the call fail, which is output. A start it took, sent to the Effector once it is
  back, was signed before that process started. The start is compared on the wall clock, and a step back of that clock
  moves it nowhere: a start whose time reads before it is refused whatever the clock reads now (the clocks' part is
  under Consequences).
- **The Orchestrator's side.** `@jr2/orchestrator` speaks the wire through an injected transport (the unit tests' seam,
  [ADR-0010](0010-bdd-acceptance-tests.md)). The Instance Effector's address is derived from the namespace,
  `jr2-instance-effector.<namespace>.svc:8082`, and its key from the signing key (`effectorKey`): the Orchestrator
  stores neither. A Sandbox Effector's key is derived from its Sandbox's name, and the Orchestrator reaches it through
  the Custodian's uplink, as it reaches the Harness beside it: a Sandbox has no Service (ADR-0084). A Sandbox Effector
  has one replica, the container in its Sandbox's pod. The real transport resolves the Instance Effector's name to every
  replica's address; a start goes to one of them, and to the next only when a replica was never reached or answered that
  it is stopping. An answer without the Effector's signature is not the Effector's, and never an outcome. To a start it
  is an answer lost and to a poll a replica gone (its address may be stale): every replica is asked. When asking every
  replica gets one too, the Effect settles `unknown`, with that reason, and is not sent again, `idempotent` or not: no
  retry changes the key the answer is checked with. So a key that is not the Effector's, or another process on its
  address, makes the call fail and never holds the run in its state. A signed answer that is not the wire's shape is a
  jr2 defect: the Effect errors. The Custodian's own answer to a dial is not an answer lost either: when the uplink
  answers that it sent nothing on to the Effector (ADR-0042), the replica was never reached, and a start goes to the
  next replica or settles as not sent.
- **Replica-aware.** Every answer names the replica that holds the Effect — its pod name and its address, as the
  signature names it (above). A poll to a replica that does not hold the Effect gets 404 with `state: unknown` and that
  replica's name. A replica that gets SIGTERM refuses a new Effect (503, `error: stopping`, which starts nothing),
  finishes the Effects in flight, and stays until each outcome was read or `JR2_EFFECTOR_DRAIN_SECONDS` is spent. An
  outcome nobody reads is dropped 10 minutes after it settled: the Orchestrator stops polling an Effect whose state
  exited.
- **Scrubbing, last, before the answer is signed.** Every string that leaves goes through it: an http body, its headers'
  values and names (a name reaches the Effector case-folded, so it is matched with case folded), error text — and then
  the whole encoded answer. It matches every secret the Effector holds, not only the ones the current Effect names — and
  the placement key, as `[secret:effector-key]`: a key that reached the Agent would sign a start from bash — in three
  kinds of form: the exact value; its usual encodings (base64 in both alphabets, padded and not, alone or inside a
  longer encoded string — a server that base64-encodes a dump of the request's headers puts the value at any byte
  offset, so the characters that hold only the value's own bits are a form at each of the three offsets;
  percent-encoding; JSON-escaping); and what the Effector built from it for this Effect (the `Authorization` value it
  sent, `base64(user:password)`, a definition header it filled from the secret, the url with the secret in its path, and
  that url as the server sees it, its path and query), each with the same encodings. An encoding has more than one
  spelling, and a server echoes in its own encoder's, so each common spelling is a form: percent-encoding that leaves
  only the unreserved characters, or also `/` (Python's `quote`), or `!'()*` (`encodeURIComponent`), or the reserved
  ones (`encodeURI`), or a path's characters, a form's `+` for a space, Go's query and path escapes, each in upper and
  lower hex; JSON with or without `\/`, with or without `<`, `>`, `&` as `\u003c`, `\u003e`, `\u0026`, with or without
  every non-ASCII character as `\uXXXX`, `\b` and `\f` or their `\u` forms, U+2028 and U+2029 as `\u2028` and `\u2029`
  or as they are, and `\u` hex in either case. A match becomes `[secret:<name>]`. A body is scrubbed as it streams,
  across chunk borders, with a window one byte shorter than the longest form — and before it is bounded: a secret that
  straddles the cut to the tail was replaced whole before the cut. The Effector refuses to start with a secret shorter
  than 8 characters, and names it: a shorter one would match ordinary text. `jr2 up` refuses a short one earlier, a
  literal and a value in the user's own Secret alike (see the secrets list below); the Effector's refusal is for a
  Secret edited after the converge.
- **Every Effect secret that an Effector holds is a file in its own mount**, `/run/jr2/secrets/<name>` (the name a
  composer binds to an Open secret, too), read once at start. One trailing `\n` or `\r\n` is taken off, as the Custodian
  does. A push credential's secret files (`identity`, `sign.identity`, `sign.private.asc`) are held and scrubbed like
  every Effect secret; `password` holds a Stand-in (below). A value changed after the start reaches the Effector when
  its pod rolls; the template digest below makes the next `jr2 up` roll it.
- **On a Sandbox Effector, the Custodian holds the value of each bearer, Basic or header secret, and of the token of a
  push over https**, which git sends in a Basic header. The Effector holds its Stand-in, as a file in the same place,
  and sends it where the value goes; the Custodian puts the value in its place toward the host that the Effect or the
  push fixes, as it does for a Held secret
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). That host is then an Intercepted
  host of the Sandbox (ADR-0084). A signing key and the ssh push key stay values in the Effector's container: a Stand-in
  cannot be swapped into a signature, and the push over ssh goes to a Tunneled host, where the Custodian does not see
  inside the connection. A credentialed command's secrets and a secret in a url's path stay values there too. Workspace
  code in the pod can reach a Stand-in of the Effector only as it can reach the Effector's other files: not at all,
  because it executes nothing in that container (ADR-0005). A Sandbox with rootful Docker access is the exception: there
  Workspace code can be root in the guest, which reads each file of the Effector's container, its key, its Effect
  secrets and Stand-ins, and the push and signing keys
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). With the key it can
  sign a start of each Effect that the Effector holds, and sign an answer as the Effector: it can stop the Effector and
  give the Orchestrator, in its place, an outcome of its choice for each of its Effects. With a signing key it can sign
  a commit as the key's owner. The Effector holds the whole push Secret of each entry that a push of its Sandbox
  matches, so it holds the entry's signing key also for a push that does not sign. So `jr2 up` warns at each converge
  for such a Workspace, and names the signing key of each entry that a push of the Effector matches, signed or not.
  Rootless Docker access keeps the Effector's files out of reach, as no Docker access does.
  - The Stand-in of a header secret is the Sandbox's own, which the provision writes into `<sandbox>-standins` and
    projects into the Effector's `/run/jr2/secrets` alone, never into the Harness container. The Stand-in of a push
    token is its `git.credentials` entry's: `jr2 up` writes it as `password` in the entry's push Secret, which the
    Orchestrator projects, and writes the token alone into the entry's token Secret, `jr2-git-push-<hash>-token`, which
    the Orchestrator does not project and the Custodian reads. The Custodian's Role names the token Secret and never the
    push Secret: the push Secret holds the ssh push key and the signing key, which stay the Effector's.
  - The Custodian swaps only what it can find (ADR-0059): the Stand-in alone, one scheme and the Stand-in, or the
    password of a Basic pair. `jr2 up` refuses, with the fix, a header of a file-body `http` that holds a secret in
    another form (a Basic user from a secret, text on both sides of it), and a secret that such a header holds and that
    a credentialed command or a url's path of the same Effector also names: one file cannot hold both the value and the
    Stand-in. Name two secrets. It also refuses such a header secret toward `http://` on a port other than 80, or toward
    `https://` on port 80: the Custodian reads plain HTTP on port 80 alone and ends TLS on each other port of an
    Intercepted host (ADR-0084), so the call cannot work. And it refuses a secret whose binding name (`effector_` and
    the name, each character other than a letter or a digit written as three) is longer than the 128 characters that the
    Custodian's control process takes: use a shorter name.
  - An LFS upload of a push over https spends the token as the push does. A server on the push url's host that puts the
    batch request's pair into its upload and verify actions (Gitea does) hands the value back into the Effector's
    container, and git-lfs sends it as given; the Custodian carries that pair toward the same host alone (ADR-0059). A
    server that makes a credential of its own for such an action is not served: the Custodian refuses it with 403, and
    the push is `rejected` at `upload` (ADR-0067). Such a server takes the push over ssh.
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
  files; a JSON or text body; a timeout. Outcomes:
  - `response`: the status, every header, the content type, the size, and the body when it is text (a `text/*` type,
    JSON, XML, a form, JavaScript; with no type, what its first bytes sniff as), bounded to a byte limit and marked
    `truncated` past it. A body that is not text is never returned: its size and type are.
  - `unreachable`: nothing was sent — the name did not resolve, the connection or TLS failed.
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
  the session, so a replica keeps no session between Effects and the replica rules of `http` hold unchanged. The start
  names the server and nothing else of it: the server's url, the name of its secret and its `timeout` are in
  `effector.json`, which `jr2 up` writes from the `mcp` block, and the secret goes as `Authorization: Bearer <value>`.
  The client declares no capability, so a server that asks for input gets none: the Effect settles `input-required`. An
  answer is read as JSON, or as an event stream until the message that answers the request. A result's `text` and its
  `structured` are each bounded to the start's `maxBody`, 64 KiB by default as for an `http` body; past it the Effector
  cuts the text (a `structured` past the bound is dropped, not cut into JSON that does not parse) and sets `truncated`.
  Every string of the output is scrubbed, as an `http` body is. A redirect is not followed. The outcomes and their
  meaning are ADR-0067's.
- **The host is fixed, in the Effector.** The Effector's config (`effector.json`, written by `jr2 up` from the Effects'
  plain data) lists each scheme, host and port an Effect placed there names, with the secrets that Effect names — the
  host its definition fixes, the host of an `mcp` Effect's server url in `jr2.config.ts`, or for a url the package left
  Open, the one the composer's `customize()` bound
  ([ADR-0054](0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md)); `jr2 up` refuses a Machine
  whose Open url nothing bound, so no entry of `effector.json` is ever a guess. Each Hook adds the hosts that its kind
  declares for a follow-up (the `slack` kind: `https://hooks.slack.com`), with no secret (above). A request to another
  target, or with another secret, is `refused`. A redirect is the response and is never followed: it would send the
  request, and its `Authorization`, to a host the definition did not fix. No proxy is read from the environment. The
  trust is the system roots and the instance's `caBundle` ([ADR-0020](0020-private-ca-trust-is-a-named-concept.md)), and
  on a Sandbox Effector also its Sandbox's CA, because a host whose secret the Custodian holds is an Intercepted host. A
  Sandbox Effector's calls cross the Fence to the Custodian, as every call of its Sandbox does (ADR-0084). A host that
  such an Effect calls with no secret needs an entry on the Sandbox's Egress list, as each host with no secret does:
  `jr2 up` refuses to converge while it has none, and prints the entry to add.
- **One list of secrets; placement is read, never declared, and naming is placement on both sides.** The top-level
  `secrets` list replaces `harness.heldSecrets`; its entry is ADR-0059's
  (`{ name, value | valueFrom.secretKeyRef, hosts?, headers?, paths? }`). A pod gets the secrets something in it names:
  a Workspace's pod the Held secrets its `workspace()` lists under `secrets: [...]`, the model keys its Agents'
  providers read and the secrets of the MCP servers its Agents name; the Instance Harness the model keys and the MCP
  server secrets of its `"none"` Agents only; an Effector what its Effects name with `secret("name")` (an `http` Effect:
  the Instance Effector; an `mcp` Effect, which names its server's secret through the server: the Instance Effector; an
  `http` whose body is a Worktree file: the Sandbox Effector of the Workspace whose body invokes it; a credentialed
  command: that Sandbox Effector), and the name a composer binds to an Effect's `secret(open)` with `customize()`
  (ADR-0054) is placed the same way, in that Effect's Effector alone, once bound — `jr2 up` refuses an Open secret
  nothing bound. A Hook with a `mac` verifier places its secret in the Instance Effector the same way. `hosts`,
  `headers` and `paths` are a Held secret's binding, never its placement (ADR-0059). One derivation
  (`secretPlacementsOf`) places both kinds, and the held manifest, the Custodian config and the held values' Secret of
  each Harness pod come from it. Both is both, and `jr2 up` reports it per pod. An entry nothing names goes nowhere, and
  `jr2 up` warns: `secrets[i] (<name>) is named by nothing; goes nowhere`. There is no `placement:` key: naming is the
  placement. `jr2 up` prints one line per secret with its placements, and one per pod with what it holds
  (`Workspace of workflow "coding": Custodian holds ANTHROPIC_API_KEY (provider), JIRA_TOKEN`,
  `the Instance Effector: holds jira`,
  `Workspace of workflow "coding": Sandbox Effector (image the Sandbox Image) holds aws; pushes Repo Slot "app" with git.credentials "*"`
  — for a slot the run or a `customize()` binds, `with the git.credentials entry its url matches at provision`). Right
  after the walk, before anything is built or applied, it refuses an Effect of any kind or a `workspace()` that names a
  secret the list does not hold (with the line to add) and a literal Effect secret shorter than 8 characters, saying
  why. A `valueFrom` names a key of the user's Secret, which `jr2 up` checks once it reaches the cluster: the key
  exists, and its value is 8 characters or more, measured as the Effector reads the file (bytes, one trailing newline
  off). `jr2 up` keeps that length and a keyed digest of the value, never the value, and refuses a short one with the
  same line. The digest rolls the Instance Effector (its Deployment, below), which reads the value once at start; The
  Effector refuses to start with an empty or short value, for a Secret edited after the converge. A secret reaches only
  the pods where something names it: a literal is written into the placement's own Secret, and a `valueFrom` is
  projected from the user's Secret by reference, never copied. `git.credentials` stays its own list: a match keyed by
  url prefix, not a named value.
- **The Instance Effector's objects.** `jr2 up` converges them when a registered Machine places an Effect there or a
  Hook has a `mac` verifier or a kind that declares a follow-up host, and deletes them otherwise; it reports either
  (`instance effector: converging (<workflow>/<slot> or hook <name>; secrets …; grace …)` or `instance effector: none`).
  All four are named `jr2-instance-effector`:
  - A **Deployment**, one replica, rolling with surge and no gap, so a rollout runs the old pod beside the new one: the
    `jr2-harness` image, command `/opt/jr2/bin/effector`, non-root, no privilege escalation, every capability dropped, a
    read-only root filesystem, an emptyDir scratch as `$HOME`, no ServiceAccount token, the control tier's PriorityClass
    ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)). Its pod template carries
    `jr2.dev/effector-digest`, an HMAC over every secret input keyed with the signing key, so an edit rolls it at the
    next `jr2 up`: a literal's value, a `valueFrom`'s reference, and a digest of the value in the user's Secret, keyed
    with the signing key, which `jr2 up` takes when it measures the value and keeps in place of it.
    `terminationGracePeriodSeconds` is the longest timeout among the Effects placed there plus 30 s for the outcome to
    be read; the drain ends 5 s before it.
  - A **headless Service** that publishes addresses that are not ready: "ask every replica" is its name's addresses, a
    stopping replica among them.
  - A **NetworkPolicy** that admits ingress from this Instance's Orchestrator only. Egress stays open: the pod calls the
    hosts its Effects name, and its calls do not go through the Custodian.
  - The **Secret**: each literal Effect secret placed there, `effector.json` (the targets, and the MCP servers that its
    `mcp` Effects name), and the placement's key, `effectorKey(signing key, "instance")`, which `jr2 up` derives from
    the kept signing key. "Nothing stored" means nothing stored by the Orchestrator: the Kubernetes Secret is the store,
    as for every credential. The secrets are files under `/run/jr2/secrets`, mode 0400; the kubelet makes them readable
    by the pod's `fsGroup`, and the pod has one container. `harness.env` and `harness.envFrom` may not name this Secret,
    nor a Workspace's `jr2-effector-<pod>`, a Sandbox's `<sandbox>-effector`, or a `git.credentials` entry's `jr2-git-*`
    (ADR-0059's R13).
- **A Workspace's Sandbox Effector's objects** (ADR-0059). `jr2 up` reads, for each `workspace()`, the Effects placed
  there below it, down to the next `workspace()` — every `push`, `http` whose body is a Worktree file and credentialed
  `command`, from their plain data, statically — and writes two objects for a Workspace with one, none for one without.
  Each Workspace is keyed by its placement route (ADR-0059), an inline-invoked one included, and `jr2 up` refuses a
  Machine in which two Workspaces would share one key (a `workspace()` reached through another's body, ADR-0059), so two
  Workspaces never share these objects. The walk lists the Effects per route, not per Machine: a Machine composed both
  in a `workspace()` and outside one is placed, and checked, at each:
  - the **Secret** `jr2-effector-<pod>` (labelled with its pod key, deleted when its Workspace no longer places an
    Effect there): each literal Effect secret those Effects name that the Effector holds as a value, and `effector.json`
    — the targets its file-body `http`s call, and `commands: true` when it holds a credentialed command;
  - the **manifest** `effector-<pod>.json` in `jr2-held` beside the pod's Held manifest: names only — the projected
    sources of the Effector's `/run/jr2/secrets` (that Secret's keys, and each `valueFrom` key of the user's own Secret
    by reference), its pushes by Repo Slot (`pushes: [{ slot, sign }]`), and each secret whose file is its Stand-in
    (`standIns`), by its binding in the pod's Held manifest.

  No push credential is placed per Workspace (ADR-0051). `jr2 up` writes each `git.credentials` entry's push and sign
  credentials into that entry's own Secret (ADR-0051), and at provision the Orchestrator matches each pushed slot's url
  — static, per-run or `customize()`-bound, one path — to its entry and projects that entry's Secret, in the pod
  template of the Sandbox CR, into the Effector's `/run/jr2/secrets` at `@git/<name>/` — a directory no secret's file
  can take, since `@` is no character of a secret's name — and into no other container. The Orchestrator reads no value.

  The provision reads the pod's manifest, as it reads its Held one, and adds the `effector` container when one is there
  (ADR-0005): its image is the `workspace()`'s `effector: { image }`, resolved like the User Container's, or the Sandbox
  Image; its per-pod key is `effectorKey(signing key, <Sandbox name>)`, derived like the Sandbox token and written into
  `<sandbox>-effector`, a Secret the CR owns, which only that container mounts, beside `effector.json`. Each pod's key
  is its own: a request signed for one Sandbox is refused by every other. The container's readiness probe is an exec
  probe every second, which asks its `/healthz` from inside the container, and which passes only once the Effector holds
  its key and listens, so the pod, and with it the Sandbox (ADR-0063), is Ready only when the Effector serves. A pod
  Ready on the Harness's probe alone would let a body's first Effect request be signed before the Effector's process
  started, which the Effector refuses, unsigned, and the Effect would settle `unknown`. The provision writes no Service
  for it: the Orchestrator reaches it through the Custodian's uplink, the one peer of a Sandbox on the Fence (ADR-0084).
  The Custodian gets the value of each bearer, Basic or header secret of these Effects, and of each push token, as it
  gets the Held secrets of the pod (ADR-0059).

- **The log is a contract.** `jr2.effector` lines: `ready placement=… replica=… secrets=<names> targets=N`,
  `action=start effect=… kind=… method=… host=…` (a push logs `host=-`), `action=settle effect=… outcome=…` (and
  `status=…` for an http response), `action=stop effect=…`, `action=stop-kept effect=…` (a stop of an Effect the replica
  did not hold, kept), `action=drop effect=… reason=unread`, `action=drain`, `action=drain-ended waiting=N`, and
  `action=exit reason=…` for a start that cannot serve. Never a value, a path, a query, a header or a body.

## Considered options

- **A bearer on the Effector's port.** Rejected: a Sandbox pod's containers share one network namespace, so a process
  the Agent starts can bind the Effector's port while it is down, and a bearer would be sent to it.
- **A code generator for the wire types.** Rejected for now: the wire is small. Later, zod 4 emits JSON Schema and Go
  types can be generated from it; the fixtures stay either way.
- **Follow redirects.** Rejected: the host is the definition's, and a redirect names another.
- **A StatefulSet for the Instance Effector**, as the Instance Harness is. Rejected: a one-replica StatefulSet deletes
  the old pod before it creates the new one, so a rollout would cut an Effect in flight; the Effector keeps nothing a
  stable name or volume would hold.
- **Check a Hook's `mac` in the Orchestrator.** Rejected: the Orchestrator runs every Machine's code, and an HMAC secret
  in its process can sign a forged delivery. The check costs one call on the signed wire for each delivery.
- **A verifier container of its own** for the Hook door. Rejected: it would be the same binary, with the same secret
  mount and the same signed wire, so a second pod adds a Deployment, a key and a NetworkPolicy and closes nothing.
- **A `placement:` key on a secret.** Rejected: naming a secret in an Effect is what places it, and a key would be a
  second statement that can disagree with the first.

## Consequences

- **Not a goal of scrubbing:** a transformed secret (a hash, a truncation, an encoding not listed above), a partial
  echo, a side channel. The claim is that an Effector does not return a secret it holds, in the forms it sent or in
  common encodings.
- **A value that the Custodian holds is not the Sandbox Effector's to scrub.** The Effector holds only its Stand-in, so
  an upstream that echoes the value hands it back unscrubbed, as ADR-0059's response echo says. An LFS server that puts
  the push's pair into its actions is such an upstream: the token is then in the Effector's memory for the upload.
- **What a credentialed command's child can still do.** It reads the secret the command names — the author put it there,
  and a file the Agent wrote that the argv runs reads it too — and it reaches each host that its Sandbox's Egress list
  permits (ADR-0084), so the claim is the three of ADR-0067: the Agent never reads or spends the secret from its own
  container (except in a Sandbox with rootful Docker access, above), the tool sees a pinned commit and not the live
  Worktree, and the output is scrubbed. It shares the Effector's uid, so it can signal the Effector (a fault of its own
  run, not a leak) and connect to its port, where nothing without the key is accepted. It cannot outlive its Effect
  (rule 1), share a temporary tree with another child (rule 3), or be alive beside a `gpg-agent` (rule 2).
- **A long GPG push delays a concurrent credentialed command** by its duration, against that command's timeout, and the
  reverse. Rejected: refusing a credentialed command beside a GPG-signing push at `jr2 up` — the hole is open only while
  a GPG push signs, so the rule is that the two never overlap; and a second container per credentialed placement — its
  child would still share a uid with that container's Effector and could spend that container's key, so it would need
  Landlock anyway, plus a key, a Secret, a port and a NetworkPolicy per placement.
- **A node with no Landlock in the kernel that runs Workspace code runs no Sandbox** (ADR-0077). A Sandbox placed there
  fails at provision, naming the node; the fix is a kernel with `landlock` in its LSM list. In the Kata case that kernel
  is the guest's, which has it. The home cluster's nodes are arm64, so the Effector binary and the Kit images need
  `linux/arm64` builds there.
- **A field added to the wire skews with a live Sandbox.** Go decodes with unknown fields disallowed, and a live Sandbox
  keeps the runtime it started with ([ADR-0037](0037-an-instance-builds-its-sandbox-images-jr2-injects-the-harness.md)).
  So after a `jr2 up` that adds a request field, as the push start's `pairs` and `base` are, the Orchestrator sends that
  field to an Effector that started before it, and that Effector refuses the request until its Sandbox starts again. jr2
  accepts this and has no wire versioning: the refusal is a failed Effect, never a wrong push.
- An `unknown` outcome is the Machine's to route. jr2 sends an `http` call again only when the author marked it
  `idempotent` ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)).
- The Effector's Go tests run Landlock for real on the host's kernel: a child that reads the key, an unnamed secret or
  `@git`, or writes the Worktree, ends with a permission error and an answer with no secret in it; one that reads its
  named secret from env and from its file succeeds; a child of the child is confined too; a failing probe stops the
  start of the Effector, with the node in the reason. And the three rules of "One child cannot reach another" run with
  real processes: a `setsid` escapee, and an escapee of that escapee, is dead once its command has settled; a live
  command's daemon, under its keeper, lives through the settle of another Effect beside it; the keeper ends what its
  child left and answers the child's own end; a command started during a GPG push runs only after the agent is gone, and
  the reverse, with no sample of that Effector's processes seeing both alive — the command's child matched to its
  scratch, and the agent known from a witness in place of `gpg-agent` that tells the test before the launcher runs and,
  after it exits, which processes the agent left, so an agent that lives less than one sample is never missed; a waiter
  past its timeout settles timed out and never runs late; a child's `TMPDIR` write is invisible to the next child, and
  `/tmp` refuses both; a signed DELETE ends a credentialed command's group, `exited` with SIGTERM, a program that
  catches SIGTERM gives its code beside the signal, a child that ignores SIGTERM is killed past the grace (`exited` with
  SIGKILL), an unsigned DELETE stops nothing, a DELETE on a push or an `http` path answers 405, and a command start that
  arrives after a DELETE of its id runs nothing, while a push or an `http` start does.
- The `@kind` tier carries the proofs a unit test cannot: an echo server in the seed namespace answers each header and
  the url in every encoding, and the run's snapshot, its feed and the answer the model reads must hold no form of the
  value — the step decodes every base64 and percent-encoded run it reads, so a leak of what the Effector built
  (`Bearer <value>`, a Basic pair, the url, a header) cannot pass as clean; two replicas and an Orchestrator restart
  during a call, and a rollout during a call, must give one send; and the port takeover — a process in the Harness
  container binds a stopped Sandbox Effector's port — must get a signed start that names a secret and holds no value of
  it, and the Effect must settle `unknown`; and a credentialed command reads its secret from env and from its file,
  scrubbed, says `dirty` over an uncommitted edit, a child of its child cannot read the Effector's key, and a command
  whose state exited is gone from the Effector container.
- **The Orchestrator's Role reads no Secret.** On Secrets it has `create` and `patch` only — it server-side applies its
  own per-Sandbox slot Secret `jr2-custodian-slot-<i>`, Stand-in Secret `<sandbox>-standins` and `<sandbox>-effector`
  (ADR-0084) — and no `get` and no `list`; on ConfigMaps `create` and `patch` (a Sandbox's trust ConfigMap
  `<sandbox>-trust`, ADR-0059). A test holds the Role to that list. RBAC cannot pin `create` to a name and
  `resourceNames` has no prefix form, so the per-Sandbox names cannot be enumerated. What it closes: the enumeration of
  Secrets and the plain read, so a fault that gives code execution in the Orchestrator does not reach the Effect
  secrets, the clone and push Secrets or a user's Secret through `get`
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). Two residuals stay: a PATCH answers with the object,
  so a caller that knows a Secret's name can still read it; and a Role that creates pods (agent-sandbox makes the
  Sandbox's pod from the template that the Orchestrator writes) can mount a Secret into one — the shape every Kubernetes
  controller shares. Closing the first fully means that a component of jr2 other than the Orchestrator makes the
  per-Sandbox Secrets, a later decision.
- **The start time asks the clocks to agree.** A replica refuses a request signed before its process started, by the
  Orchestrator's clock against its own. If the Orchestrator's clock is behind by more than the time between a replica's
  start and the first request it gets, that request is refused as unsigned: to the Orchestrator an answer lost, so every
  replica is asked, and a call not marked `idempotent` settles `unknown` with nothing sent. The clocks of a cluster's
  nodes agree far closer than that.
- **A step back of a clock is the same disagreement.** A request carries only a wall time, and the start is compared on
  the wall clock. When a replica's clock steps back right after its start (a host's clock sync; a WSL2 host steps it
  back by 1.6 s to 2.9 s about every 30 s), a request signed in the step's length after the start can read as signed
  before it, and is refused: the answer lost above, never a start taken. The reverse is the guard's limit: a start
  signed by a clock that reads later than the replica's start, by more than the time between the signing and that start,
  reads as signed after it. The guard holds as far as the clocks agree. On a WSL2 host, the `@kind` tier meets the first
  case: a scenario that calls the Instance Effector in the first second after `jr2 up` gets the refusal, and fails.
  Three of four runs of the whole tier had one such failure (2026-11-29; the Effector's own clock read 0.36 s before its
  start at the refusal).
