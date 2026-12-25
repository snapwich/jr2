// One kind's list and watch (ADR-0063): the loop that each watch of the Orchestrator runs, and its
// cache. The Workspace watch (workspace-watch.ts) and the Command watch (command-kube.ts) share it.
//
// The loop is list → watch → watch → … and it is honest about what it does not know:
//
//   - list: the cache becomes the list, and every name whose object changed (or went) is told.
//   - watch from the last resourceVersion, with bookmarks and `timeoutSeconds=240`. EVERY
//     bookmark's resourceVersion is kept, so a resume after a quiet period starts from a recent
//     point rather than one the API server may have compacted away.
//   - the server closes the watch → resume from the last resourceVersion. So does
//     `UND_ERR_BODY_TIMEOUT`: fetch's 300s body timeout is a quiet stream, not a failure.
//   - ANY `ERROR` event → re-list. A resume that is too old arrives as `ERROR` with code 410
//     INSIDE an HTTP 200; no other ERROR leaves the resourceVersion usable either.
//   - anything else (the API server unreachable, a refused request) → back off, then resume.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import { KubeError, type KubeClient, type KubeKind, type KubeObject } from "./kube-client.ts";

/** The ask a watch makes (ADR-0063): the API server closes it well inside fetch's 300s body
 * timeout. */
export const WATCH_TIMEOUT_SECONDS = 240;

// --- one kind's list and watch -----------------------------------------------------------------------

/** The lists that the watches of this process made after their first list (ADR-0087). */
let relists = 0;

/** How many times a watch of this process listed again after its first list (ADR-0087): a resume
 * that the API server refused, or an `ERROR` in a stream. A count of the process, which the
 * metrics read at each scrape. */
export function kubeRelists(): number {
  return relists;
}

export type KindWatch<T extends KubeObject> = {
  cache: Map<string, T>;
  readonly listed: boolean;
  stop(): void;
};

/** The list → watch loop of one kind, its cache, and a word to `changed` for each name that changed
 * (or went) — every name, on a re-list. */
export function watchKind<T extends KubeObject>(
  client: KubeClient,
  kind: KubeKind,
  opts: {
    namespace: string;
    labelSelector?: string;
    backoffMs: number;
    log: (line: string) => void;
    what: string;
    changed: (name: string) => void;
    synced: () => void;
  },
): KindWatch<T> {
  const cache = new Map<string, T>();
  const controller = new AbortController();
  const state = { listed: false };
  const backoffFloor = opts.backoffMs;
  const selector = opts.labelSelector ? { labelSelector: opts.labelSelector } : {};

  /** The cache becomes the list; told: every name whose object changed or went. */
  const replace = (items: T[]) => {
    const before = new Map(cache);
    cache.clear();
    for (const item of items) {
      const name = item.metadata?.name;
      if (name) cache.set(name, item);
    }
    const first = !state.listed;
    state.listed = true;
    if (!first) relists++;
    if (first) opts.synced();
    for (const name of new Set([...before.keys(), ...cache.keys()])) {
      if (first || before.get(name)?.metadata?.resourceVersion !== cache.get(name)?.metadata?.resourceVersion) {
        opts.changed(name);
      }
    }
  };

  const loop = async () => {
    let rv: string | undefined;
    let backoff = backoffFloor;
    while (!controller.signal.aborted) {
      try {
        if (rv === undefined) {
          const list = await client.list<T>(kind, opts.namespace, selector);
          replace(list.items);
          rv = list.resourceVersion;
        }
        const events = client.watch<T>(kind, opts.namespace, {
          resourceVersion: rv,
          ...selector,
          timeoutSeconds: WATCH_TIMEOUT_SECONDS,
          signal: controller.signal,
        });
        let heard = false;
        for await (const event of events) {
          if (event.type === "ERROR") {
            // 410 Gone (too old) or anything else: this resourceVersion cannot be trusted.
            rv = undefined;
            break;
          }
          heard = true;
          backoff = backoffFloor; // the stream is healthy
          const object = event.object;
          const next = object.metadata?.resourceVersion;
          if (next) rv = next;
          if (event.type === "BOOKMARK") continue;
          const name = object.metadata?.name;
          if (!name) continue;
          if (event.type === "DELETED") cache.delete(name);
          else cache.set(name, object);
          opts.changed(name);
        }
        // The server closed the watch (its timeout, or after an ERROR): resume at once — unless it
        // said nothing but an ERROR, or nothing at all, which a healthy server does not do twice:
        // a beat keeps a misbehaving one from being asked in a hot loop.
        if (!heard) await sleep(backoffFloor, controller.signal);
      } catch (err) {
        if (controller.signal.aborted) return;
        // fetch's body timeout: the stream was quiet for 300s. A resume, not a failure.
        if (isBodyTimeout(err)) continue;
        // A 410 on the request itself (not inside the stream) is the same verdict as the event.
        if (err instanceof KubeError && err.status === 410) rv = undefined;
        opts.log(
          orchestratorLine("watch-failed", ["watch", opts.what], ["retry_ms", backoff], ["error", errorOf(err)]),
        );
        await sleep(backoff, controller.signal);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  };
  void loop();

  return {
    cache,
    get listed() {
      return state.listed;
    },
    stop: () => controller.abort(),
  };
}

/** Undici's code for a body that sent nothing for its `bodyTimeout` — on the error or its cause. */
function isBodyTimeout(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return (
    code(err) === "UND_ERR_BODY_TIMEOUT" || code((err as { cause?: unknown } | null)?.cause) === "UND_ERR_BODY_TIMEOUT"
  );
}

/** Wait `ms`, or less if the loop stops. The abort listener goes when the timer fires: the loop's
 * signal lives as long as the process, and one listener per back-off would pile up on it. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
