// A stand-in for `proxy`'s record of the fetches (`/_jr2/fetches`, ADR-0053), in this process, for
// the tests of the cut on a local remote: each read counts one more ask of each slot's Repo, with the
// cache's word that `mode` chooses. So a cut's read before its fetch and its read after it see one
// ask, and that ask's word. `fake-proxy.ts` is the stand-in that serves the fetch itself.

import type { FetchesReader, FetchResult, RepoFetches } from "../../src/provider/proxy-reach.ts";

export type FakeFetches = {
  read: FetchesReader;
  /** What the cache says of the next asks: `fresh`, `stale` (with `reason`), or `none` (no word). */
  mode: "fresh" | "stale" | "none";
  reason: string;
  /** The reads so far. */
  reads: number;
};

/** The time of the cache's last remote fetch, in each word. */
export const LAST_FETCHED = "2026-12-05T09:30:00Z";

export function fakeFetches(slots: readonly string[] = ["app"]): FakeFetches {
  const logs = new Map<string, { count: number; results: FetchResult[] }>(
    slots.map((s) => [s, { count: 0, results: [] }]),
  );
  const state: FakeFetches = {
    mode: "fresh",
    reason: "fatal: unable to access 'https://example.test/': Could not resolve host",
    reads: 0,
    read: async () => {
      state.reads++;
      const out: RepoFetches[] = [];
      for (const [slot, log] of logs) {
        if (state.mode !== "none") {
          log.count++;
          log.results.push({
            seq: log.count,
            at: LAST_FETCHED,
            freshness: state.mode,
            lastFetched: LAST_FETCHED,
            ...(state.mode === "stale" ? { reason: state.reason } : {}),
            status: 200,
          });
          if (log.results.length > 16) log.results.splice(0, log.results.length - 16);
        }
        out.push({ slot, url: "", identity: "", count: log.count, results: [...log.results] });
      }
      return out;
    },
  };
  return state;
}
