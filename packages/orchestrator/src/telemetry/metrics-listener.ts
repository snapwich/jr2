// The metrics listener (ADR-0087): plain HTTP on a port of its own, with no token. `GET /metrics`
// answers the OpenMetrics text; another path is 404, and another method on `/metrics` is 405. It
// never awaits a store. It shares the event loop of the API, so its work is bounded (M-6): the text
// is made at most once in METRICS_CACHE_MS, whatever the count of scrapes, and the listener holds
// at most METRICS_MAX_CONNECTIONS connections, each with a bound on its time.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OPENMETRICS_CONTENT_TYPE } from "./metrics.ts";
import { errorOf, orchestratorLine } from "../lib/log.ts";

/** The path of the metrics. */
export const METRICS_PATH = "/metrics";
/** How long one text of the metrics answers each scrape, in milliseconds. A scraper asks each 15 s
 * or more, so a text of up to 1 s ago is as current as a new one; a flood of scrapes then costs the
 * event loop one text a second, not one for each scrape. */
export const METRICS_CACHE_MS = 1_000;
/** The most connections that the listener holds at one time. A few scrapers each keep one. */
export const METRICS_MAX_CONNECTIONS = 64;
/** The timeouts of a connection: 5 s for the headers of a request, 10 s for the whole request. */
export const METRICS_TIMEOUTS = { headersTimeout: 5_000, requestTimeout: 10_000 } as const;

/** A metrics listener that listens. */
export type MetricsListener = {
  address: AddressInfo;
  /** Stop listening and end each open connection. */
  close(): Promise<void>;
};

/** Listen on `port` (0: a port that the kernel gives) at `hostname`, and answer with `text()`. */
export async function listenMetrics(opts: {
  text: () => string;
  port: number;
  hostname: string;
  /** How long one text answers each scrape. Default: {@link METRICS_CACHE_MS}. */
  cacheMs?: number;
  /** The clock of the cache, in milliseconds. Tests give their own. */
  now?: () => number;
}): Promise<MetricsListener> {
  const now = opts.now ?? Date.now;
  const cacheMs = opts.cacheMs ?? METRICS_CACHE_MS;
  let cached: { at: number; body: string } | undefined;
  const server: Server = createServer(METRICS_TIMEOUTS, (req, res) => {
    // The path with no URL parse: a target such as `//[` is not a URL, and a parse that throws
    // here would end the process.
    const path = (req.url ?? "/").split("?", 1)[0];
    if (path !== METRICS_PATH) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found\n");
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "GET" }).end("method not allowed\n");
      return;
    }
    let body: string;
    try {
      const at = now();
      if (cached === undefined || at - cached.at >= cacheMs || at < cached.at) {
        cached = { at, body: opts.text() };
      }
      body = cached.body;
    } catch (err) {
      console.error(orchestratorLine("metrics-failed", ["error", errorOf(err)]));
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("the metrics failed\n");
      return;
    }
    res.writeHead(200, { "content-type": OPENMETRICS_CONTENT_TYPE }).end(body);
  });
  server.maxConnections = METRICS_MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.hostname, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    address: server.address() as AddressInfo,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
