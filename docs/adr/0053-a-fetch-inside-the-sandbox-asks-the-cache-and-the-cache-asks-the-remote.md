# A fetch inside the Sandbox asks the cache, and the cache asks the remote

[ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md) makes the Instance's cache the only
thing that fetches from a remote. A cache that fetches only at an attach leaves a clone stale from inside the Sandbox.
The grill of 2026-09-13 took the concrete case: a human pushes a fix to `master`, the coder at `request_changes` must
rebase onto it now, and the human in the User Container of the same pod wants the same commit. A refresh interval is not
a freshness model. **How a fetch inside a Sandbox reaches the remote, and who may ask** is one decision.

## Decision

- **`origin` is the Repo's own https url.** The attach clones `https://<host>/<path>.git`, also for a Repo whose url is
  an ssh url, and `git remote -v` shows that url. Git speaks its ordinary protocol and prints its ordinary output. The
  Sandbox's resolver answers the host with the Custodian's address
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and the host of each Repo of a Workspace is an
  Intercepted host of its Sandbox ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). So
  the host of a Repo is a DNS name, never an address, in any spelling (ADR-0084). `proxy` refuses a bound url whose host
  is an address at its load, and `jr2 up` refuses it first; `proxy` skips such a per-run url, and the attach refuses it.
  The cache fetches a Repo over https, http or ssh only: a local path and a `git://` url are not a Repo's url, and
  `jr2 up` refuses a bound one. `proxy` knows the Repos of its Workspace. A request for git's fetch service on the path
  of one of them (`…/info/refs?service=git-upload-pack` and `…/git-upload-pack`) does not go to the host: `proxy` sends
  it to the Instance's cache, with the Repo's url and the pair's capability (ADR-0051), and it removes each header of
  jr2's name (`Jr2-…`) that the Sandbox sent, so a Sandbox never gives a capability of its own. So `git fetch`,
  `git pull`, `git ls-remote origin` and `git fetch --dry-run` all pass through it, and every fetch inside a Sandbox is
  a fetch of the remote's now. Nothing else in git talks to a remote, so `status`, `log` and `rebase` stay local. No
  program of jr2's is on this path in the Sandbox.
- **The fetch is the ask.** When the cache gets a fetch for a Repo, it fetches that Repo from its remote first, then
  answers from the bare cache. The ask is a coalescer: however many fetches are in flight before one lands, the remote
  is fetched once, and a remote fetch that started before an ask does not satisfy it. What the caller sees is a fetch on
  a slow handshake, never an early return and never a partial state.
- **The scope is the Workspace's Repos, and no seat gains a credential.** `proxy` sends to the cache only a fetch on the
  path of a Repo of its own Workspace: the bound Repos of its facts, and the per-run urls of its Workspace object
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). The
  cache admits Custodians alone, each for the Repos that its capability names, and it reaches the remote with the clone
  credential of the Repo's entry (ADR-0051). The Sandbox holds none before and none after. The Menu is untouched: a
  fetch is not something the Agent _says_, it is something it _does_. No Machine declares anything: the ability is
  ambient in every Sandbox, the way Working tools are.
- **A push from the Sandbox is refused, with the reason.** A request for git's push service (`git-receive-pack`) on the
  path of a Repo gets 403 from `proxy`, and the text says that a Machine's `push` publishes a branch
  ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)).
- **Each other request to the Repo's host follows the Egress list.** The host is an Intercepted host, so `proxy` carries
  a request there only when an entry or a granted secret permits the host, and it removes each credential header that is
  not the product of a swap (ADR-0059). So `gh` works with a token that the Workspace grants, through its Stand-in.
- **Freshness degrades, absence does not, and the caller is told.** A remote fetch that fails or outruns the cache's
  budget lets the cache answer from the objects that it holds, ADR-0051's stance for attach. The cache says the result
  of each ask in headers of its answer: `Jr2-Freshness` (`fresh` or `stale`), `Jr2-Last-Fetched` (the time of the last
  remote fetch that passed) and, when stale, `Jr2-Stale-Reason` (git's error). `proxy` removes them from the answer to
  the Sandbox. For each Repo it keeps a count of the asks and the result of each of the last 16, and the Harness reads
  them on the pod's loopback ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). So the
  attach and a cut know the result of a fetch from the cache's own word, and read nothing that git prints. A cut reads
  the count before its fetch and the results after it. When one of them is `stale`, or when none came, its output
  carries the warning in `stale`: `jr2: remote fetch failed (<git's error>); serving the cache as of <lastFetched>`. The
  cut then uses what the clone holds, and a branch name that the clone does not hold is `refused`, because the remote
  cannot confirm that it is new ([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)). For a
  person or an Agent at a shell, the cache also adds that warning as one line to a fetch's progress channel, which git
  prints after `remote: warning:`. Git opens that channel only when a fetch asks for objects. So a `git fetch` in a
  clone that holds every ref of the cache, and a `git ls-remote`, get the cache's refs and no line.
- **One fetch at a time in a clone.** All Worktrees of a clone share `refs/remotes/origin/*`, and git updates a ref only
  if it still holds the value that the fetch read. So two fetches that overlap on a moved remote can fail with
  `cannot lock ref`. The failure does no harm, but it costs a Turn. So `proxy` carries one fetch of a Repo at a time for
  its Sandbox, to the end of the answer, and the next one waits. Git writes its refs after the answer ends, so a short
  window stays in which a second fetch can still fail so. ADR-0075 holds the measurements.
- **Every seat that holds the checkouts can fetch.** The fetch url and the path of the CA bundle are in the shared
  `default/.git/config`, and the bundle is a file of `/work` (ADR-0059). So a human in the User Container gets the same
  `git fetch` as the Agent, with no env and no credential of their own ([ADR-0005](0005-sandbox-pod-composition.md)).
- **A large file is fetched as a commit is.** A Repo that stores files with Git LFS needs nothing from the Machine or
  the image. The attach writes git-lfs's filter into the clone's config by absolute path, to a static git-lfs beside the
  guest agent, with no `git lfs install`. It also writes git-lfs's four hooks (`post-checkout`, `post-commit`,
  `post-merge`, `pre-push`), each calling that git-lfs by absolute path, where the clone has no such hook: git-lfs
  writes a missing hook itself, and its hook calls `git lfs` on PATH, which fails in a seat with no git-lfs on PATH. A
  hook that is there stays, so a user's own hook is kept. The User Container mounts that folder read-only, so the filter
  works in each seat (ADR-0005). The attach sets the clone's LFS url to the endpoint of `origin` itself, which wins over
  a `.lfsconfig`, so git-lfs asks at the Repo's own path. `proxy` sends that ask to the cache. The cache serves a
  download only, and only of an object that a pointer in a commit of its bare repository names: an ask for another
  object gets 404, and the cache calls no server for it. It downloads the object from the Repo's LFS server with the
  entry's credential (ADR-0051), checks its size and its SHA-256, keeps it, and sends it. An upload from the Sandbox
  gets 403: a `push` uploads. So any checkout in the Sandbox's `/work` works, of any commit, as it does in a clone with
  no LFS. Each Command pod that holds a clone is the exception: there each large file is its pointer
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). Such a pod runs a `command`
  with a secret or with `pin`, or the programs of a pinned Script. An object that the remote cannot give and the cache
  does not hold fails git-lfs's checkout, with jr2's line in the answer. A cold attach can download for longer than one
  HTTP request may wait, so `POST /attach` answers 202 while the attach runs, and the Orchestrator asks again with the
  same body until it ends.
- **Names.** `fetch` is what an Agent, a human and the cache do; an _ask_ is what makes the cache fetch. The url that a
  human reads in `git remote -v` is the Repo's url, never the cache key: a key is a derived folder name, never chosen by
  a human (ADR-0051).
- **What stays.** An attach is a clone on this same path, so it fetches before it runs. There is no CLI verb: the human
  who wants the fetch is in the Sandbox, where `git fetch` is the verb. The cache fetches at no interval.

## Considered options

- **The run asks**: a body primitive before a Turn, or on `request_changes` re-entry, the way attach asks on entry.
  Rejected as the only path: it covers what the author foresaw and nothing an Agent discovers mid-Turn.
- **A Menu pick** (`need_fresh`, declared with `defineEvent`, a `fetching` state the pick transitions to). Rejected: a
  Turn boundary per fetch, an author opt-in per state, and a transition for something that moves the Machine nowhere. A
  fetch is not part of a Machine's Vocabulary.
- **A named Menu tool** (`mcp__jr2__fetch` beside the Menu's events). Rejected: the model must learn a tool and remember
  to call it before the verb it already knows, and a human at a shell gets nothing from it.
- **A refresh interval.** Rejected: polling per Repo, and the latency is still the interval.
- **`origin` as a command**: git's `ext::` transport ran a program of jr2's in the Sandbox, which asked for a fetch on
  jr2's control path and then read a cache that the pod mounted from its node. Rejected: it needs a program of jr2's
  with a credential route in every seat, and a folder of the node in each Sandbox (ADR-0051). And `git remote -v` then
  shows a command, so a tool that reads the repository from `origin`, as `gh` does, finds none.
- **A name of jr2's own as `origin`.** Rejected for the same last reason.
- **The line on the progress channel as the only word of a stale answer**, which a cut read from git's output. Rejected:
  in git's protocol v2 a fetch first lists the refs, and that answer has no progress channel. When the clone holds every
  ref that the cache holds, which is the case against a remote that is down, git asks for no object and the channel
  never opens. So the cut got no line, and made a new branch that the remote had not confirmed.
- **Fail the fetch when the remote fails.** Rejected: attach chose availability (ADR-0051), and the Agent's `git fetch`
  would be less reliable than the cache that serves it.

## Consequences

- **A Repo's host is an Intercepted host of each Sandbox that has that Repo.** Each https request of the Sandbox to that
  host ends its TLS at `proxy`, so a client there that does not trust the Sandbox's CA, or that pins the host's
  certificate, fails (ADR-0059).
- A fetch inside a Sandbox is a remote round trip through `proxy` and the cache, seconds rather than milliseconds. Every
  git command that fetches pays it; none that does not.
- The cache is one pod for the Instance. While it is down, a fetch and an attach get `proxy`'s 502 with the reason, and
  work that does not fetch goes on.
- git-lfs keeps each object that it smudges in the clone's own `.git/lfs/objects`, so a Sandbox's disk holds each
  checked-out large file two times. That disk is `/work`'s, which is not part of the Size that the Workspace states
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)).
- The folder of the guest agent carries git-lfs, so a second program that jr2 ships is in every seat of every Sandbox.
- The `bash` tool's own timeout still bounds a fetch the way it bounds any slow command.
