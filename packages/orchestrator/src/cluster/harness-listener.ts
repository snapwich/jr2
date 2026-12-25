// The Orchestrator's listener for Harnesses (ADR-0058, ADR-0013): port 9443 of its Service, where
// the Harness of a placement makes its calls for an Agent — the Menu, a pick, a delivery's poll, a
// notice heard, a batch of a conversation's entries.
//
// The wire is mutual TLS (`pinned-tls.ts`). The Harness names its placement as the TLS server
// name. For that name the listener proves the placement's key (`placementKey`), and it accepts only
// the key of that placement's Harness, which a seam gives (`HarnessKeys`: later it is read from the
// status of the Workspace object; for `instance`, from the Instance's config). So:
//   - a server name that is not a placement, a placement with no known key, a client with no
//     certificate, and a client whose certificate the pinned key did not sign are refused in the
//     handshake: the listener reads no byte of them;
//   - after the handshake the key is compared again, before the HTTP parser gets the socket;
//   - a request on a good connection speaks as the placement's Harness, and nothing else: the
//     listener serves the five agent routes alone, and gives the app the placement's control
//     principal (an internal bearer that never leaves this process). So only the Harness of a
//     placement speaks for the Turns that are placed there (ADR-0013, ADR-0076), and its key is no
//     Caller: it reaches no Gate.
//
// Everything a connection sends is bounded: the handshake, the key read, the headers, the time of
// a request, and the count of connections.

import { orchestratorLine } from "../lib/log.ts";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  createSecureContext,
  createServer as createTlsServer,
  type Server as TlsServer,
  type TLSSocket,
} from "node:tls";
import { getRequestListener, type HttpBindings, type Http2Bindings } from "@hono/node-server";
import { makeKeyCert, parseRawKey } from "@jr2/agent-protocol/key-cert";
import { INSTANCE_HARNESS_SERVICE } from "../config/names.ts";
import { isPlacement, placementKey } from "./placement-key.ts";
import { peerProved, pinnedServerOptions } from "@jr2/agent-protocol/pinned-tls";
import { controlToken } from "../config/tokens.ts";
import { INSTANCE_PLACEMENT } from "@jr2/agent-protocol/wire";

/** The port of the listener for Harnesses, on the Orchestrator's Service. */
export const HARNESS_LISTENER_PORT = 9443;

/** How long the handshake, the key read and the check may take. */
export const LISTENER_HANDSHAKE_MS = 10_000;
/** The most connections that the listener holds at one time. */
export const LISTENER_MAX_CONNECTIONS = 1024;
/** The longest a key read (the seam) may take. */
const KEY_READ_MS = 5_000;

/**
 * The public key of a placement's Harness, raw 32 bytes, base64: what the listener and the client
 * of `harness-client.ts` accept for that placement. Undefined when the Orchestrator knows none.
 * A seam: later it reads the status of the Workspace object (ADR-0058).
 */
export type HarnessKeys = (placement: string) => string | undefined | Promise<string | undefined>;

/** The routes that a Harness may call (ADR-0013). Any other path is 404, and goes to no route. */
const AGENT_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "GET", path: /^\/agents\/[^/]+\/surface$/ },
  { method: "POST", path: /^\/agents\/[^/]+\/events$/ },
  { method: "GET", path: /^\/agents\/[^/]+\/deliveries\/[^/]+$/ },
  { method: "POST", path: /^\/agents\/[^/]+\/notices$/ },
  { method: "POST", path: /^\/agents\/[^/]+\/conversation$/ },
];

export type HarnessListenerOptions = {
  signingKey: Buffer;
  harnessKeys: HarnessKeys;
  /** The Orchestrator's app (`createApp`): the agent routes are its, with its authenticator. */
  fetch: (request: Request) => Response | Promise<Response>;
  /** The name that the app's agent registrations record for a placement (ADR-0013): `instance`
   * is the Instance Harness's, the others are their own. */
  registrationName?: (placement: string) => string;
  log?: (line: string) => void;
  handshakeMs?: number;
};

/** The name an agent registration records for a placement: today the Instance Harness's Service
 * for `instance`, and the Workspace's own name for the others. */
export function registrationNameOf(placement: string): string {
  return placement === INSTANCE_PLACEMENT ? INSTANCE_HARNESS_SERVICE : placement;
}

export type HarnessListener = {
  readonly tls: TlsServer;
  readonly http: HttpServer;
  /** Listen on a port; resolves with the address. */
  listen(port: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
};

async function readKey(keys: HarnessKeys, placement: string): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => keys(placement)),
      new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), KEY_READ_MS))),
    ]);
    return parseRawKey(raw);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The listener: a TLS server whose good connections go to an HTTP server of the agent routes. */
export function harnessListener(opts: HarnessListenerOptions): HarnessListener {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const handshakeMs = opts.handshakeMs ?? LISTENER_HANDSHAKE_MS;
  const nameOf = opts.registrationName ?? registrationNameOf;
  /** The placement of each good connection. */
  const placements = new WeakMap<Socket, string>();

  // The default context answers a client that names no placement: its anchor is of a key that no
  // one holds, so OpenSSL refuses each client certificate in the handshake.
  const nobody = makeKeyCert();
  const server = createTlsServer({
    ...pinnedServerOptions(makeKeyCert(), nobody.publicKey),
    handshakeTimeout: handshakeMs,
    SNICallback: (servername, cb) => {
      if (!isPlacement(servername)) return cb(new Error("not a placement"), undefined);
      void readKey(opts.harnessKeys, servername).then((key) => {
        if (key === undefined) return cb(new Error("no Harness key for this placement"), undefined);
        try {
          cb(null, createSecureContext(pinnedServerOptions(placementKey(opts.signingKey, servername), key)));
        } catch (err) {
          cb(err instanceof Error ? err : new Error(String(err)), undefined);
        }
      });
    },
  });
  server.maxConnections = LISTENER_MAX_CONNECTIONS;
  // A refused handshake is told nothing, and its socket goes.
  server.on("tlsClientError", (_err, socket) => socket.destroy());

  const listener = getRequestListener(async (request: Request, env: HttpBindings | Http2Bindings) => {
    const placement = placements.get(env.incoming.socket as Socket);
    const path = new URL(request.url).pathname;
    if (
      placement === undefined ||
      !AGENT_ROUTES.some((route) => route.method === request.method && route.path.test(path))
    ) {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    // The caller is the placement's Harness, by its key: its control principal, with the slot it
    // states (ADR-0076). A bearer that the Harness sent is dropped: the key is the credential.
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${controlToken(opts.signingKey, nameOf(placement))}`);
    const init: RequestInit & { duplex?: "half" } = { method: request.method, headers };
    if (request.body !== null) {
      init.body = request.body;
      init.duplex = "half";
    }
    return opts.fetch(new Request(request.url, init));
  });
  const http = createHttpServer({ requestTimeout: 60_000, headersTimeout: 10_000, maxHeaderSize: 16 * 1024 }, listener);

  server.on("secureConnection", (socket: TLSSocket) => {
    socket.pause();
    const placement = socket.servername;
    const timer = setTimeout(() => socket.destroy(), handshakeMs);
    void (async () => {
      const key = isPlacement(placement || undefined)
        ? await readKey(opts.harnessKeys, placement as string)
        : undefined;
      clearTimeout(timer);
      if (socket.destroyed) return;
      if (key === undefined || !peerProved(socket, key)) {
        log(
          orchestratorLine(
            "refuse",
            ["reason", "key"],
            [
              "msg",
              "a connection on the Harness listener did not prove the Harness key of its placement; it is closed (ADR-0058)",
            ],
          ),
        );
        socket.destroy();
        return;
      }
      placements.set(socket, placement as string);
      http.emit("connection", socket);
      socket.resume();
    })();
  });

  return {
    tls: server,
    http,
    listen: (port, host) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host ?? "0.0.0.0", () => {
          server.off("error", reject);
          resolve(server.address() as AddressInfo);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
