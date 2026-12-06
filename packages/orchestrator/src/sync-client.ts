// The sync's client (ADR-0067): after a push whose published commit is not the Agent's own, the
// Orchestrator asks the Workspace's Harness to move the Agent's branch to it (`POST /sync`), carrying the bundle the Sandbox
// Effector wrote. The bundle travels through here, never through a shared volume: the Worktree is
// read-only on the credentialed side, and nothing the Effector writes is a channel into the Agent's
// container but this one call, which moves one ref. The Harness's answer is a report the next push
// never trusts.

import { routedFetch } from "./custodian-client.ts";
import { harnessTransport, harnessWireOf, type HarnessPinned, type HarnessWire } from "./harness-transport.ts";
import type { SyncAnswer, SyncRequest } from "./wire.ts";

/** The Harness's sync, as a push drives it. It never throws: a Harness that cannot be reached, or
 * that refuses, answers `not-synced` with the reason — the push's outcome stands either way. */
export interface SyncPort {
  sync(req: SyncRequest, signal: AbortSignal): Promise<SyncAnswer>;
}
export type SyncPortFactory = (endpoint: string, bearer?: string, pinned?: HarnessPinned) => SyncPort;

/** How long a sync may take before it answers `not-synced`: its git steps are bounded at 120 s each. */
const SYNC_TIMEOUT_MS = 5 * 60_000;

export function createSyncPort(options: { baseUrl: string } & HarnessWire): SyncPort {
  // The Workspace's Harness wire (ADR-0058): its mutual TLS, or the bearer of the old path. The
  // default `fetch` of the old path is `routedFetch` (through the Custodian to a slot address).
  const wire = harnessTransport(options.baseUrl, options, routedFetch);
  const fetchImpl = wire.fetch;
  return {
    sync: async (req, signal) => {
      const url = new URL("/sync", wire.baseUrl).toString();
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...wire.auth },
          body: JSON.stringify(req),
          // Bounded: a Harness that never answers is a sync that did not finish, never a push held open.
          signal: AbortSignal.any([signal, AbortSignal.timeout(SYNC_TIMEOUT_MS)]),
        });
        const text = await res.text();
        if (!res.ok) return { sync: "not-synced", reason: `the Harness refused the sync (${res.status}): ${text}` };
        return JSON.parse(text) as SyncAnswer;
      } catch (err) {
        return { sync: "not-synced", reason: `the Harness could not be reached: ${(err as Error).message}` };
      }
    },
  };
}

/** The real factory: the Workspace's Harness, on its mutual TLS or with its bearer (ADR-0058). */
export const harnessSyncPort: SyncPortFactory = (endpoint, bearer, pinned) =>
  createSyncPort({ baseUrl: endpoint, ...harnessWireOf(bearer, pinned) });
