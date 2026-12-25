// The kind tier's UNSYNCABLE Repo (ADR-0051): `sandboxed`'s body, bound to a url the seed's host
// admits by prefix and serves nothing at. What it proves is degrade-not-die: `jr2 up` tells the
// Instance's Repo cache of this Repo, the cache's probe fails, and the instance serves anyway —
// every other kind scenario passing IS that claim. `jr2 status` names the Repo with git's own
// error, and a run of THIS workflow — the one that needs the Repo — faults at its clone naming the
// slot and git's error, while nothing else in the instance is held on it.

import { workspace } from "@jr2/orchestrator";
import { body } from "./_body.ts";

export const machine = workspace(body, {
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/missing.git", ref: "main" } },
});
