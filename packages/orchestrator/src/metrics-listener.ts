// The metrics listener (ADR-0087): plain HTTP on a port of its own, with no token. `GET /metrics`
// answers the OpenMetrics text; another path is 404, and another method on `/metrics` is 405. It
// reads the text at each request and never awaits a store.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OPENMETRICS_CONTENT_TYPE } from "./metrics.ts";
import { errorOf, orchestratorLine } from "./log.ts";

/** The path of the metrics. */
export const METRICS_PATH = "/metrics";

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
}): Promise<MetricsListener> {
  const server: Server = createServer((req, res) => {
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
      body = opts.text();
    } catch (err) {
      console.error(orchestratorLine("metrics-failed", ["error", errorOf(err)]));
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("the metrics failed\n");
      return;
    }
    res.writeHead(200, { "content-type": OPENMETRICS_CONTENT_TYPE }).end(body);
  });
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
