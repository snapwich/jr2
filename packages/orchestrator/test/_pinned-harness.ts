// A fake Harness in a Custodian, socket-free (ADR-0010): it serves its routes ONLY behind the
// mutual TLS of ADR-0058, as the Custodian composition's `serveOrchestrator` does on 8443. It
// proves `own`, accepts only a client that proves `pins`, and records each request with its
// `authorization` header, so a test can assert that the key, not a bearer, is the credential.
// The test hands it linked pairs of streams through `connect`.

import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import type { KeyCert } from "@jr2/agent-protocol/key-cert";
import { KEY_REFUSED, KeyRefusal, peerProved, pinnedServerOptions } from "@jr2/agent-protocol/pinned-tls";
import { linkedPair } from "./_tls-pair.ts";

export type PinnedRequest = { method: string; url: string; authorization?: string; type?: string; body: Buffer };

/** `answer` writes the answer of each request, after its body was read whole. */
export function pinnedHarness(
  own: KeyCert,
  pins: string,
  answer: (req: PinnedRequest, res: ServerResponse) => void,
): { requests: PinnedRequest[]; connect: () => Duplex; connections: () => number } {
  const requests: PinnedRequest[] = [];
  let connections = 0;
  const http = createHttpServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const seen: PinnedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        ...(req.headers["content-type"] ? { type: req.headers["content-type"] } : {}),
        body: Buffer.concat(chunks),
      };
      requests.push(seen);
      answer(seen, res);
    });
  });
  const tls = createTlsServer(pinnedServerOptions(own, pins));
  tls.on("tlsClientError", (_e, s) => s.destroy());
  tls.on("secureConnection", (s: TLSSocket) => {
    if (!peerProved(s, pins)) return void s.destroy();
    http.emit("connection", s);
  });
  const connect = () => {
    connections++;
    const [server, client] = linkedPair();
    tls.emit("connection", server);
    return client;
  };
  return { requests, connect, connections: () => connections };
}

/** The `fetch` to an Effector that refuses the Orchestrator's key. The Effector is a Go server and
 * says so with a TLS alert; a Node server gives no alert for another key, so no fake here can. That
 * `pinnedFetch` makes this error of an alert is a test of `pinned-tls.test.ts`, and that the Effector
 * gives the alert is one of `identity_test.go`. */
export const refusedByEffector: typeof globalThis.fetch = async () => {
  throw new TypeError("fetch failed", { cause: new KeyRefusal(KEY_REFUSED, "the peer refused this side's key") });
};

/** Answer JSON. */
export function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
