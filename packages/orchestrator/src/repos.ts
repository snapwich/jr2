// The shape of `GET /repos` (ADR-0014): what `jr2 status` reads. No object names a Repo, and the
// Orchestrator has no way to the Instance's cache (ADR-0051): `jr2 status` reaches the cache with
// the rights of the person who runs it. So the Orchestrator writes and reads no Repo resource, and
// its route answers no Repos. The types stay while the CLI still reads the route.

/** One node's view of a Repo, as the cache agent reports it on the resource's status. */
export type RepoNodeState = {
  node: string;
  /** A clone exists on this node. */
  present: boolean;
  /** The last attempt — a probe, a clone, or a fetch — succeeded. */
  synced: boolean;
  /** Which of the three the last attempt was. A failed Probe is `jr2 status`'s signal for a Repo
   * no pod on the node mounts yet; only a failed Clone fails a Sandbox waiting on that node. */
  attempted?: "Probe" | "Clone" | "Fetch";
  lastAttempt?: string;
  /** The last successful clone or fetch. */
  lastFetched?: string;
  /** git's own words; absent when synced. */
  lastError?: string;
};

/** One `Repo` resource as the instance reports it (`GET /repos`). */
export type RepoStatus = {
  // repo-identity.ts makes the key.
  /** The cache key: the resource's name, the hostPath leaf, `/repos/<key>`. */
  key: string;
  /** The Binding's own spelling — what the cache clones. */
  url: string;
  identity?: string;
  /** A registered Machine binds it — never evicted by `jr2 gc`. */
  bound: boolean;
  /** When a run last attached it — the eviction clock for a Repo nothing binds. Absent while only
   * the boot has stated it: a bound Repo no run has attached yet. */
  lastAttached?: string;
  nodes: RepoNodeState[];
};
