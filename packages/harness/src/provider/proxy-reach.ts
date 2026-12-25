// The Harness's reach of `proxy`, on the Custodian pod's loopback (ADR-0059, ADR-0053):
//
//   - Each model call and each call to a remote MCP server goes to `proxy`'s loopback listener, as
//     plain HTTP, at `/<target id>/<rest>`. `proxy` knows the URL of each id, so the Harness names no
//     host. The ids are `model-<provider id>` for a model provider (a catalog provider or the custom
//     provider) and `mcp-<server name>` for a remote MCP server: `jr2 up` writes the `targets` of
//     each `proxy` with these ids, and the URL of each (the provider's `baseUrl`, the gateway of
//     `harness.catalog`, or the server's `url`).
//   - The Harness holds Stand-ins only: `jr2-held-<NAME>` for each Held secret that its Agents use
//     (`JR2_HELD_SECRETS`, a list of names). A Stand-in is not a secret: it means something only to
//     `proxy`, and only on the listener of its callers. So the Harness reads no file for it.
//   - `GET /_jr2/fetches` gives what the Instance's cache said of each fetch of a Repo: the count of
//     the asks and the last results. A cut reads the count before its fetch and the results after
//     it: one `stale`, or none, makes the cut `stale` (ADR-0075).
//
// The loopback is reached only by the containers of the Custodian, and each is jr2's own, so this
// wire has no TLS, and the Harness trusts no CA of jr2's. What `proxy` says is still checked for its
// shape and bounded: the reasons in it are git's words, which a remote chose.

/** Where `proxy`'s loopback listener is, when the env names none: its config's default
 * (`listen.harness`, packages/custodian/internal/proxy). */
export const PROXY_LOOPBACK = "http://127.0.0.1:9080";

/** The env that names `proxy`'s loopback listener: `http://<loopback address>:<port>`. */
export const PROXY_LOOPBACK_ENV = "JR2_PROXY_LOOPBACK";

/** The env that names the Held secrets whose Stand-ins this Harness holds: names, comma-separated. */
export const HELD_SECRETS_ENV = "JR2_HELD_SECRETS";
/** The names of the Held secrets that the `workspace()` grants to its Sandbox (ADR-0059). */
export const GRANTED_SECRETS_ENV = "JR2_GRANTED_SECRETS";

/** The route of `proxy`'s loopback listener that gives each Repo's fetches. */
export const FETCHES_ROUTE = "/_jr2/fetches";

/** The Stand-in of the Held secret `name` (ADR-0059). */
export const standInOf = (name: string): string => `jr2-held-${name}`;

/** The id of `proxy`'s target for the model provider `provider`. */
export const modelTargetOf = (provider: string): string => `model-${provider}`;

/** The id of `proxy`'s target for the remote MCP server `server`. */
export const mcpTargetOf = (server: string): string => `mcp-${server}`;

/** An id that `proxy` takes: at most 64 bytes, no `/ ? # %`, and not jr2's own routes (`_`). */
const TARGET_ID = /^[^_/?#%][^/?#%]{0,63}$/;

/** A Held secret's name, as `jr2 up` takes it: a C identifier, which a shell can read. */
const HELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * The URL of a target on the loopback: `<loopback>/<id>`. Throws for an id that `proxy` never has,
 * so that no name of the config becomes a path of jr2's own routes or of another target.
 */
export function targetUrl(loopback: string, id: string): string {
  if (!TARGET_ID.test(id)) {
    throw new Error(`"${id}" is no id of a target of proxy: at most 64 bytes, with no / ? # % and no leading _`);
  }
  return `${loopback}/${encodeURIComponent(id)}`;
}

/**
 * `proxy`'s loopback listener, from `env`: `JR2_PROXY_LOOPBACK`, else {@link PROXY_LOOPBACK}. Only
 * plain HTTP to a loopback address, with no path: the Harness sends Stand-ins there, and no
 * other host may get them.
 */
export function proxyLoopbackOf(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env[PROXY_LOOPBACK_ENV] || PROXY_LOOPBACK;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${PROXY_LOOPBACK_ENV} ${JSON.stringify(raw)} is not a URL (ADR-0059)`);
  }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "localhost";
  if (u.protocol !== "http:" || !loopback || u.username !== "" || u.password !== "" || u.search !== "") {
    throw new Error(
      `${PROXY_LOOPBACK_ENV} ${JSON.stringify(raw)} is not http://<loopback address>:<port>: the Harness sends ` +
        "Stand-ins only to proxy on the pod's loopback (ADR-0059)",
    );
  }
  if (u.pathname !== "/" && u.pathname !== "") {
    throw new Error(`${PROXY_LOOPBACK_ENV} ${JSON.stringify(raw)} has a path: a target's id is the first part`);
  }
  return `${u.protocol}//${u.host}`;
}

/**
 * The Stand-ins that this Harness holds, by the Held secret's name: one for each name of
 * `JR2_HELD_SECRETS`. Throws for a name that is not a C identifier.
 */
export function heldStandIns(env: Readonly<Record<string, string | undefined>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (env[HELD_SECRETS_ENV] ?? "").split(",")) {
    const name = part.trim();
    if (name === "") continue;
    if (!HELD_NAME.test(name)) {
      throw new Error(`${HELD_SECRETS_ENV} names ${JSON.stringify(name.slice(0, 64))}, which is no Held secret's name`);
    }
    out.set(name, standInOf(name));
  }
  return out;
}

/**
 * The Stand-ins that this Harness gives to the processes of its Sandbox: one for each Held secret that the
 * `workspace()` grants (`JR2_GRANTED_SECRETS`, ADR-0059), beside those of {@link heldStandIns}. The Harness's own
 * env holds none of these: its loopback swaps only the model keys and the MCP servers' secrets, and the granted
 * names are not in `JR2_HELD_SECRETS`. Throws for a name that is not a C identifier.
 */
export function sandboxStandIns(env: Readonly<Record<string, string | undefined>>): Map<string, string> {
  const out = heldStandIns(env);
  for (const part of (env[GRANTED_SECRETS_ENV] ?? "").split(",")) {
    const name = part.trim();
    if (name === "") continue;
    if (!HELD_NAME.test(name)) {
      throw new Error(
        `${GRANTED_SECRETS_ENV} names ${JSON.stringify(name.slice(0, 64))}, which is no Held secret's name`,
      );
    }
    out.set(name, standInOf(name));
  }
  return out;
}

// --- The fetches of the Repos (ADR-0053, ADR-0075) ---------------------------------------------------

/** The cache's word on one ask, as `proxy` keeps it. */
export type FetchResult = {
  seq: number;
  at: string;
  freshness: "fresh" | "stale";
  lastFetched?: string;
  reason?: string;
  status: number;
};

/** What `proxy` keeps of one Repo: the count of its asks, and its last results. */
export type RepoFetches = { slot: string; url: string; identity: string; count: number; results: FetchResult[] };

/** Reads `proxy`'s record of the fetches. Throws when it cannot be read. */
export type FetchesReader = (signal?: AbortSignal) => Promise<RepoFetches[]>;

/** The most bytes of `/_jr2/fetches` that the Harness takes: 64 Repos with 16 results each, each
 * reason at most 1 KiB, is below it. */
const MAX_FETCHES_BYTES = 4 << 20;
const MAX_REPOS = 256;
const MAX_RESULTS = 64;
const READ_MS = 10_000;

/** A reader of `proxy`'s `/_jr2/fetches` at `loopback`. `fetchImpl` is a seam of the tests. */
export function fetchesReaderOf(loopback: string, fetchImpl: typeof fetch = globalThis.fetch): FetchesReader {
  return async (signal) => {
    const timeout = AbortSignal.timeout(READ_MS);
    const res = await fetchImpl(`${loopback}${FETCHES_ROUTE}`, {
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`proxy answered ${res.status} for ${FETCHES_ROUTE}`);
    }
    const body = await boundedText(res, MAX_FETCHES_BYTES);
    return fetchesOf(body);
  };
}

async function boundedText(res: Response, max: number): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`${FETCHES_ROUTE} is longer than ${max} bytes`);
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The repos of a `/_jr2/fetches` body, each field checked for its type and bounded. Throws for a
 * body out of its form. */
export function fetchesOf(text: string): RepoFetches[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${FETCHES_ROUTE} is not JSON`);
  }
  const repos = (parsed as { repos?: unknown } | null)?.repos;
  if (!Array.isArray(repos) || repos.length > MAX_REPOS) throw new Error(`${FETCHES_ROUTE} has no list of repos`);
  const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
  const count = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : -1);
  return repos.map((r: unknown): RepoFetches => {
    const o = (typeof r === "object" && r !== null ? r : {}) as Record<string, unknown>;
    const n = count(o.count);
    const results = Array.isArray(o.results) ? o.results.slice(-MAX_RESULTS) : [];
    if (n < 0) throw new Error(`${FETCHES_ROUTE}: a repo has no count`);
    return {
      slot: str(o.slot, 256),
      url: str(o.url, 1024),
      identity: str(o.identity, 1024),
      count: n,
      results: results.flatMap((x: unknown): FetchResult[] => {
        const f = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
        const seq = count(f.seq);
        if (seq < 1 || seq > n || (f.freshness !== "fresh" && f.freshness !== "stale")) return [];
        return [
          {
            seq,
            at: str(f.at, 64),
            freshness: f.freshness,
            ...(typeof f.lastFetched === "string" ? { lastFetched: str(f.lastFetched, 64) } : {}),
            ...(typeof f.reason === "string" ? { reason: str(f.reason, 1024) } : {}),
            status: typeof f.status === "number" ? f.status : 0,
          },
        ];
      }),
    };
  });
}

/**
 * The Repo of a clone among `proxy`'s: by the Repo's identity when one is known, else by the slot.
 * `proxy` keeps one entry for each identity, under the first slot that names it, so a second slot of
 * the same Repo is found by its identity alone.
 */
export function repoOf(list: readonly RepoFetches[], slot: string, identity?: string): RepoFetches | undefined {
  if (identity !== undefined) {
    const lower = identity.toLowerCase();
    const byIdentity = list.find((r) => r.identity.toLowerCase() === lower);
    if (byIdentity !== undefined) return byIdentity;
  }
  return list.find((r) => r.slot === slot);
}

/**
 * ADR-0053's rule for one fetch: `before` is the Repo's count of asks before the fetch, `after` its
 * entry after it. Undefined when each ask of the fetch has a result and each is `fresh`; else the
 * warning, which names git's error and the time of the cache's last remote fetch. An ask with no
 * result is stale too: no result at all (the cache gave no word, or `proxy` knows no such Repo),
 * more asks than `proxy` keeps results of (one that it dropped may be the `stale` one), or a count
 * that went down (`proxy` started again, so its results are not this fetch's). Nothing confirmed
 * what the clone holds. A caller that has no count from before the fetch has no rule to apply: the
 * fetch is stale, by {@link staleWarning}.
 */
export function staleOf(before: number, after: RepoFetches | undefined): string | undefined {
  if (after === undefined) return warning("proxy keeps no fetch of this Repo", undefined);
  const last = [...after.results].reverse().find((r) => r.lastFetched !== undefined)?.lastFetched;
  if (after.count < before) return warning("proxy's count of asks went down during this fetch", last);
  const mine = after.results.filter((r) => r.seq > before);
  const stale = mine.find((r) => r.freshness === "stale");
  if (stale !== undefined) return warning(stale.reason || "the remote did not answer", stale.lastFetched ?? last);
  if (mine.length === 0) return warning("the cache gave no word on this fetch", last);
  if (after.count - before > mine.length) {
    // More asks landed than `proxy` keeps: the word on the dropped ones is not known.
    return warning(`the cache's word on ${after.count - before - mine.length} asks of this fetch is not known`, last);
  }
  return undefined;
}

/** ADR-0053's warning for a fetch whose cache's word cannot be known: `reason` says why. */
export function staleWarning(reason: string): string {
  return warning(reason, undefined);
}

/** ADR-0053's warning, with no control character, at most 1 KiB. */
function warning(reason: string, lastFetched: string | undefined): string {
  const said = `jr2: remote fetch failed (${reason}); serving the cache as of ${lastFetched ?? "no remote fetch that landed"}`;
  // eslint-disable-next-line no-control-regex
  return said.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 1024);
}
