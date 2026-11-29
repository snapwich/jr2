# A Sandbox's workspace is a private local clone of a read-only cache, not a shared worktree

Each Sandbox gets its **own** `.git` by running a local `git clone --shared` from a canonical bare checkout that is
mounted **read-only**, rather than a `git worktree add` against a single shared `.git`. The clone borrows objects from
the checkout (via alternates) for fast, disk-cheap setup but owns its refs, index, HEAD, config, and — critically — its
**lock files**, so a Sandbox contends only with itself. The checkout it borrows from is a **node-local cache** the
operator keeps (ADR-0051), one per repository per node, so a Sandbox can be scheduled on any node.

## Why

jr gave every feature a `git worktree`, but all worktrees resolved through **one** `default/.git`. Git serializes access
to that shared state with lock files, so concurrent commit/fetch/rebase/ref updates across worktrees blocked each other
_through the filesystem_. That contention is the bottleneck the whole per-pod isolation design exists to kill — so the
worktree model had to change, not just move into pods. A private `.git` removes the shared lock surface **by
construction**; that is the load-bearing claim, and it does not depend on a measurement. A PoC corroborated it directly
(same concurrent churn: lock-retries present with a shared `.git`, zero with private clones) and confirmed setup stays
worktree-cheap (`--shared` `.git` ~7M vs a worktree's ~7M, vs a full copy ~33M).

The isolation is the point, not the speed: the read-only source plus a private pod-local clone is what confines an
Agent's blast radius to its own pod (it physically cannot write — or `gc` — the canonical source or any sibling's work),
which is the Sandbox thesis (GLOSSARY.md) applied to git.

We keep jr's worktree _ergonomics_ — fast spin-up, a working dir that looks like a totally normal checkout, one
canonical checkout everything branches from — because borrowing objects sets up about as cheaply as a worktree while
giving an independent `.git`.

## The `--shared` invariant, and how it is enforced

A `--shared` clone reads the cache's object store via `objects/info/alternates`; if an object it borrows is ever deleted
from the cache, the clone corrupts (a PoC reproduced this by `gc`-ing a writable checkout under a live clone). So the
one invariant: **objects in a cache are never deleted while clones borrow them.** Deletion only happens via
`git gc`/`prune` — including the `gc --auto` that porcelain commands (`fetch` among them) run past a loose-object
threshold, which prunes unreachable objects (e.g. commits a force-push orphaned that a long-lived clone still borrows).
Enforcement, by side:

- **Sandboxes cannot violate it**: the cache is mounted read-only, and gc is a write. Structural. A read-only mount
  alone does not hold against a privileged container in a Kata guest, which can mount the hostPath again read-write; so
  the mount's source on the node is a read-only bind of the Instance's folder, which the guest cannot make writable
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)).
- **The cache agent is the one writer per node, and it is config-pinned**: it sets `gc.auto=0`, `gc.pruneExpire=never`,
  and `maintenance.auto=false` on every checkout it clones **or adopts**, before any fetch — so neither its own fetches
  nor a human running git inside the checkout can trigger object deletion. Only a deliberate `git gc --prune=now`
  defeats it, which is `rm -rf` territory. It checks the pins at each reconcile and writes a key only when its value
  differs, because a write replaces the `config` file that a Sandbox reads
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)).
- **Maintenance that deletes no object is allowed, and it is the agent's** (scaling review R13, 2026-09-30). A cache
  that is only ever fetched accumulates a pack per fetch until every object lookup in every borrowing clone opens
  thousands of packs. So the agent consolidates on its interval, once loose objects or packs pass a count:
  `git repack -a -d -k` (one pack holding EVERY object, unreachable ones included — `-k` is the invariant, spelled as a
  flag: a force-pushed branch's commits stay for the clone that borrows them) and `git commit-graph write`. Git is built
  for readers under a repack — an open pack stays readable after its unlink, a missed object re-scans the pack list, and
  a commit-graph that git cannot open is skipped — so on the node's kernel a borrowing clone never sees an absent
  object. In a Kata guest, a fetch from the cache during the repack can fail, loudly, at a measured rate, and no object
  is lost ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). The agent
  does not pack the refs. The consolidation runs while the Sandboxes of the node fetch from the cache, `git pack-refs`
  replaces `packed-refs` by a rename, and a fetch in a Kata guest that opens that file during the rename dies
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). The refs that a fetch
  moves stay loose files. The rule for anyone who edits that command: no `--prune`, no `gc`, `gc.pruneExpire=never`
  stays, and no step replaces a file that `git upload-pack` opens by name.
- **Eviction is deletion of the whole checkout**, never of objects inside one, and only once no pod on the node mounts
  it (ADR-0051). A live clone never loses what it borrows.

The fallback where borrowing can't be made safe (a source jr2 doesn't control) is a **full copy** — fully independent,
gc-proof, at full disk and the slowest setup. An immutable generation-swap scheme (refresh = a new snapshot, old
generations released as their Sandboxes drain) was considered again as OCI image volumes in ADR-0051 and rejected there:
it buys nothing gc pinning does not, and a repack costs a full re-upload.

## Refresh is fetch-in-place; the `Repo` resource is the catalog

The catalog is the set of `Repo` custom resources in the Instance's namespace (ADR-0051): the Orchestrator creates one
per repository its Machines bind, at boot from the walk and at first attach for a per-run url, and the operator
reconciles each onto the nodes that need it. A cache is cloned when missing and fetched when present — on the resource's
interval, on demand before every attach, so a Workspace starts from the remote's now, and on demand for every fetch run
inside a pod — the worktrees' `origin` asks the cache, and the cache asks the remote (ADR-0053). `fetch` only **adds**
objects — safe under the invariant by nature. A repository that fails to sync degrades that repository, never the
Instance: a cold clone that fails fails the one provision that needed it, pointedly; a fetch that fails on a warm cache
lets the attach proceed on what the cache holds, announced as stale
([ADR-0048](0048-the-orchestrator-boots-without-its-repos.md)). The cache agent runs in-cluster, so every repository
must be **fetchable from the cluster** (an HTTPS token or deploy-key Secret for private ones — ADR-0019, ADR-0047); a
working copy that exists only on someone's host is not a valid source. Local-path urls are cloned like any other url,
never used in place. A checkout found in a node's cache directory with no `Repo` resource is adopted and pinned but not
refreshed, and is evicted like any other once nothing mounts it.

A repository is identified by its url — host plus path, with scheme, user, a trailing `/` and `.git` dropped — so every
spelling a Machine writes for one repository lands on ONE cache per node, and the expensive clone happens once per
repository per node. The directory name is derived from that identity, printed beside the url by `jr2 status`, and never
chosen by a human; there is no name to derive twice or to orphan.

## Storage shape: a cache per node

The contract every Sandbox needs is narrow — _a read-only directory per repository it attaches, on the node it runs on_
— and the writable side is always pod-local (`emptyDir`), which scales with agent count by construction. The backing is
a **hostPath directory per node** that the Instance's cache agent (a DaemonSet) populates and the Orchestrator mounts
read-only into each Sandbox's pod, with a soft affinity toward nodes already holding the repositories a Sandbox names. A
node that lacks one clones it on first need — the image-pull model, and the reason the cluster's node count is not a
limit on Sandbox placement. A single-node cluster (kind) is the one-node case of the same model; there is no separate
volume path to keep.

Read-only-ness is load-bearing twice over: nobody can write the shared thing (no write contention), and nobody can `gc`
it (the structural half of the invariant). Shell-in (`kubectl exec`) needs none of this — the cache exists purely for
fast setup.

## Where setup runs

The clone is a post-`Ready` step owned by the Orchestrator: the Sandbox CR's pod template mounts the caches and prefers
the nodes that hold them, but it knows nothing about clones or worktrees (ADR-0001, ADR-0051). `workspace()`'s attach is
one idempotent in-pod script the Harness runs on `POST /attach` (ADR-0012,
[ADR-0063](0063-the-orchestrator-watches-the-cluster.md)), once `Ready` says every cache is present and fetched. The
attach only clones. A Machine cuts each Worktree with the kit Effect `worktree()`
([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)).

## In-Sandbox layout: worktrees off the per-Sandbox clone (gwtmux convention)

"Not a shared worktree" above means _not a worktree off a fleet-shared `.git`_. **Inside** a Sandbox, worktrees are the
intended ergonomic — taken off the Sandbox's **own** clone. The per-Sandbox clone _is_ the `default/`, and the Worktrees
are its siblings, matching the layout [gwtmux](https://github.com/snapwich/gwtmux) already expects, under the slot the
Machine gave the repository (ADR-0051):

```
/work/<slot>/default/        the per-Sandbox `git clone --shared` (holds the pod-local .git; stays on the Binding's base)
/work/<slot>/<name>/         `git worktree add` siblings: folders a Machine cuts, each with one branch or one commit
```

Because the layout is identical to the one used outside the cluster, existing worktree tooling works **unchanged** when
you exec into a Sandbox. Object resolution falls through: a Worktree shares the per-Sandbox `default/.git`, whose
alternates point at the read-only cache — existing objects are read from the cache, new commits land in the pod-local
`.git`. `default/` stays on the Binding's base: a branch is attached, a tag or a commit is detached, and with no base it
is the Repo's default branch, as gwtmux's `default/` is outside the cluster. No work happens in it: work happens in the
Worktrees, and `default/` is the reference tree that a human, a tool or an Agent that only reads finds where it expects
one. So `default/` is checked out before any Agent works: the attach clones with `--no-checkout`, gets the base's Git
LFS objects (ADR-0053), and then checks out the base, so that each large file is smudged and not left as its pointer. A
`default/` that stays empty would read as every tracked file deleted to `git status`, which misleads an Agent that
looks. A Worktree's folder cannot be named `default`, and a cut of the branch that `default/` holds is `refused`, with a
reason that names `/work/<slot>/default`. `origin`'s push url is the binding's own spelling, so a Machine that bound
over ssh pushes over ssh even when the cache was cloned over https.

This does **not** reintroduce jr's contention: the shared `.git` here is _per-Sandbox_, so what contends stays in one
pod and never crosses the fleet. Inside the pod it is the author's choice. A Machine that runs concurrent Agents in
Worktrees of one clone, or an Agent that spawns parallel git-touching subagents, takes that contention, and a Machine
that does not want it uses separate Sandboxes. Two things keep one clone safe to share. The attach sets `gc.auto=0` and
`maintenance.auto=false` in the clone, because a `gc` beside a cut or a commit can prune what another Worktree needs.
And all Worktrees of a clone share `refs/remotes/origin/*`, so `jr2-upload-pack` holds a per-clone lock for each fetch
(ADR-0053, ADR-0075).
