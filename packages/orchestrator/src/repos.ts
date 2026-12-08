// The shape of `GET /repos` (ADR-0014). No object names a Repo, and the Orchestrator has no way to
// the Instance's cache (ADR-0051): `jr2 status` reads the cache with the rights of the person who
// runs it. So the Orchestrator writes and reads no Repo resource, no caller gives the route a
// source of Repos, and the route answers no Repos. No part of the kit reads it.

/** One node's view of a Repo. */
export type RepoNodeState = {
  node: string;
  /** A clone exists on this node. */
  present: boolean;
  /** The last attempt — a probe, a clone, or a fetch — succeeded. */
  synced: boolean;
  /** Which of the three the last attempt was. */
  attempted?: "Probe" | "Clone" | "Fetch";
  lastAttempt?: string;
  /** The last successful clone or fetch. */
  lastFetched?: string;
  /** git's own words; absent when synced. */
  lastError?: string;
};

/** One Repo as `GET /repos` reports it. */
export type RepoStatus = {
  // repo-identity.ts makes the key.
  /** The cache key: the name of the Repo's folder in the Instance's Repo cache. */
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
