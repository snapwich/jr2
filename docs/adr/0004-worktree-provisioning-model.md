# A Sandbox's workspace is a private clone from the Instance's cache, not a shared worktree

Each Sandbox gets its **own** `.git` by a `git clone` of the Repo's url, which the Sandbox's `proxy` sends to the
Instance's cache ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md),
[ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), rather than a
`git worktree add` against a single shared `.git`. The clone owns its objects, refs, index, HEAD, config, and —
critically — its **lock files**, so a Sandbox contends only with itself. No Sandbox mounts the cache or a file of
another Sandbox, so a Sandbox can be scheduled on any node.

## Why

jr gave every feature a `git worktree`, but all worktrees resolved through **one** `default/.git`. Git serializes access
to that shared state with lock files, so concurrent commit/fetch/rebase/ref updates across worktrees blocked each other
_through the filesystem_. That contention is the bottleneck the whole per-pod isolation design exists to kill — so the
worktree model had to change, not just move into pods. A private `.git` removes the shared lock surface **by
construction**; that is the load-bearing claim, and it does not depend on a measurement. A PoC corroborated it directly
(same concurrent churn: lock-retries present with a shared `.git`, zero with private clones).

The isolation is the point, not the speed: a Sandbox shares no volume with the cache or with another Sandbox, and it
reaches the cache only as a git fetch that `proxy` carries. That is what confines an Agent's blast radius to its own pod
(it physically cannot write — or `gc` — the cache or any sibling's work), which is the Sandbox thesis (GLOSSARY.md)
applied to git.

We keep jr's worktree _ergonomics_ — fast spin-up, a working dir that looks like a totally normal checkout, one
canonical checkout everything branches from — because a clone that filters its large blobs sets up almost as cheaply as
a worktree while giving an independent `.git` (ADR-0051 holds the measure).

## The cache deletes no object

A clone that filters blobs asks the cache for one later, when a command first reads it, and that blob can belong to a
commit that no ref holds any more (a force-push orphaned it). So the one invariant: **objects in a cache are never
deleted.** Deletion only happens via `git gc`/`prune` — including the `gc --auto` that porcelain commands (`fetch` among
them) run past a loose-object threshold, which prunes unreachable objects. Enforcement, by side:

- **Sandboxes cannot violate it**: no Sandbox mounts the cache, and `proxy` sends the cache only git's fetch service
  (ADR-0053). Structural.
- **The cache is the one writer, and it is config-pinned**: it sets `gc.auto=0`, `gc.pruneExpire=never`, and
  `maintenance.auto=false` on every repository it clones, before any fetch — so neither its own fetches nor a person who
  runs git inside the cache's pod can trigger object deletion. Only a deliberate `git gc --prune=now` defeats it, which
  is `rm -rf` territory.
- **Maintenance that deletes no object is allowed, and it is the cache's** (scaling review R13, 2026-09-30). A cache
  that is only ever fetched accumulates a pack per fetch until every object lookup opens thousands of packs. So the
  cache consolidates once loose objects or packs pass a count: `git repack -a -d -k --write-bitmap-index` (one pack
  holding EVERY object, unreachable ones included — `-k` is the invariant, spelled as a flag — with a bitmap, so that
  the cache makes a clone's pack from the pack it holds) and `git commit-graph write`. Git is built for readers under a
  repack — an open pack stays readable after its unlink, a missed object re-scans the pack list, and a commit-graph that
  git cannot open is skipped — so a fetch that the cache serves during the repack sees no absent object. The rule for
  anyone who edits that command: no `--prune`, no `gc`, and `gc.pruneExpire=never` stays.
- **Eviction is deletion of a whole Repo's cache**, never of objects inside one (ADR-0051).

## Where setup runs

The clone is a step after both pods of a pair are Ready, owned by the Orchestrator: the Workspace object knows nothing
about clones or worktrees (ADR-0001, ADR-0051). `workspace()`'s attach is one idempotent step that the Harness runs
through the guest agent on `POST /attach` (ADR-0012, [ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). The
attach only clones. A Machine cuts each Worktree with the kit Effect `worktree()`
([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)).

## In-Sandbox layout: worktrees off the per-Sandbox clone (gwtmux convention)

"Not a shared worktree" above means _not a worktree off a fleet-shared `.git`_. **Inside** a Sandbox, worktrees are the
intended ergonomic — taken off the Sandbox's **own** clone. The per-Sandbox clone _is_ the `default/`, and the Worktrees
are its siblings, matching the layout [gwtmux](https://github.com/snapwich/gwtmux) already expects, under the slot the
Machine gave the repository (ADR-0051):

```
/work/<slot>/default/        the per-Sandbox `git clone` (holds the pod-local .git; stays on the Binding's base)
/work/<slot>/<name>/         `git worktree add` siblings: folders a Machine cuts, each with one branch or one commit
```

Because the layout is identical to the one used outside the cluster, existing worktree tooling works **unchanged** when
you exec into a Sandbox. A Worktree shares the per-Sandbox `default/.git`: new commits land there, and a large blob that
the clone does not hold yet comes from the cache at the first read. `default/` stays on the Binding's base: a branch is
attached, a tag or a commit is detached, and with no base it is the Repo's default branch, as gwtmux's `default/` is
outside the cluster. No work happens in it: work happens in the Worktrees, and `default/` is the reference tree that a
human, a tool or an Agent that only reads finds where it expects one. So `default/` is checked out before any Agent
works: the attach clones with `--no-checkout`, gets the base's Git LFS objects (ADR-0053), and then checks out the base,
so that each large file is smudged and not left as its pointer. A `default/` that stays empty would read as every
tracked file deleted to `git status`, which misleads an Agent that looks. A Worktree's folder cannot be named `default`,
and a cut of the branch that `default/` holds is `refused`, with a reason that names `/work/<slot>/default`.

This does **not** reintroduce jr's contention: the shared `.git` here is _per-Sandbox_, so what contends stays in one
pod and never crosses the fleet. Inside the pod it is the author's choice. A Machine that runs concurrent Agents in
Worktrees of one clone, or an Agent that spawns parallel git-touching subagents, takes that contention, and a Machine
that does not want it uses separate Sandboxes. Two things keep one clone safe to share. The attach sets `gc.auto=0` and
`maintenance.auto=false` in the clone, because a `gc` beside a cut or a commit can prune what another Worktree needs.
And all Worktrees of a clone share `refs/remotes/origin/*`, so `proxy` carries one fetch of a Repo at a time for its
Sandbox (ADR-0053, ADR-0075).
