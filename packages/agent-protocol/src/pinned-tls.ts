// The mutual TLS of each wire between the Orchestrator and a Custodian (ADR-0058): TLS 1.3, in
// which both sides prove an Ed25519 key, with no early data and no resumed session, so no bytes of
// one connection are good on another. Each side was given the other's public key, and it reads
// nothing from a certificate but the key (`key-cert.ts`).
//
// The side that accepts a connection (`pinnedServerOptions`, `peerProved`):
//   - OpenSSL checks, IN the handshake, that the pinned key signed the client's certificate (the
//     anchor of `key-cert.ts`), and the handshake's CertificateVerify proves the private key. Node
//     ends each other connection before it gives a socket (`secureConnection`), with a TLS alert only
//     to a client that shows no certificate. The server never reads a byte of such a connection: no
//     route, no 401, no 404, no body.
//   - It keeps no session (`KEEP_NO_SESSION`), so a client that sends one must make a full
//     handshake and prove its key. Node has no option for the number of tickets, so OpenSSL still
//     sends its two ticket messages. Each one names a session that no server holds: it opens nothing.
//   - After the handshake, `peerProved` compares the key again, and refuses a resumed session and
//     a protocol below TLS 1.3. A server calls it before it hands the socket to its HTTP parser.
//
// The side that dials (`dialPinned`, `pinnedFetch`):
//   - It accepts the server's certificate only when the pinned key signed it, and it compares the
//     key again in `checkServerIdentity`, before node says that the connection is secure, so not
//     one byte of a request goes to another peer. A wrong key is `JR2_PEER_KEY`.
//   - In TLS 1.3 the server checks the client's certificate AFTER the client's handshake ends, so
//     the client cannot wait for the server's word before it sends. A Node server that took the key
//     sends its ticket messages when it reads the first bytes, and one that refuses another key ends
//     the connection with no message and no alert (measured on node 24 and 26). So a request that
//     fails with no ticket message and no byte of an answer met a server that refused this side's
//     key: `JR2_KEY_REFUSED`. A server that dies after the handshake and before it reads looks the
//     same; it is called a refusal, and the caller's fault names it so.
//   - The Effector is a Go server and sends no ticket message, so its silence says nothing
//     (`noTicket`). It refuses a key with a TLS alert, and only that alert is `JR2_KEY_REFUSED`. A
//     connection that ends with no alert is an error of the transport: the Effector can have read the
//     request and died. An alert can be lost under a body of more than about 1 MB; the next request
//     to that Effector with a small body, or with none, gets it.
//   - The dialer reads only that a ticket message came. It keeps no session and sends none.
//
// One peer proves no key that its dialer trusts: the pod of a function (`dialUnproven`). The dialer
// proves its own key all the same, and it knows the pod by a value that the pod gives first.
//
// Both refusals are KEY refusals (`isKeyRefusal`), and they are not sent again: the keys of both
// sides stay the same while their pods live, so a refused key is refused on each retry (ADR-0058,
// "A refused key is a fault, not a reconnect").
//
// Everything that a peer sends is bounded: the TCP connect and the handshake each have a time, and
// a connected request has an idle time.

import { constants } from "node:crypto";
import type { ClientRequestArgs, IncomingMessage } from "node:http";
import { request } from "node:http";
import net from "node:net";
import { Readable, type Duplex } from "node:stream";
import { connect as tlsConnect, type PeerCertificate, type TLSSocket, type TlsOptions } from "node:tls";
import { anchorFor, certKey, parseRawKey, type KeyCert } from "./key-cert.ts";

/** How long a TCP connect may take. */
export const PINNED_CONNECT_MS = 2_000;
/** How long the handshake may take. */
export const PINNED_HANDSHAKE_MS = 10_000;
/** How long a connected request may go with no byte from the peer. */
export const PINNED_IDLE_MS = 300_000;

/** The code of a peer that proved another key than the pinned one. */
export const PEER_KEY = "JR2_PEER_KEY";
/** The code of a server that refused this side's key. */
export const KEY_REFUSED = "JR2_KEY_REFUSED";

/** A refusal of a key, by either side: never sent again (ADR-0058). */
export class KeyRefusal extends Error {
  readonly code: typeof PEER_KEY | typeof KEY_REFUSED;
  constructor(code: typeof PEER_KEY | typeof KEY_REFUSED, message: string) {
    super(message);
    this.name = "KeyRefusal";
    this.code = code;
  }
}

/** Is this error, or an error that it was caused by, a key refusal? */
export function isKeyRefusal(err: unknown, depth = 0): boolean {
  if (depth > 4 || typeof err !== "object" || err === null) return false;
  const { code, cause } = err as { code?: unknown; cause?: unknown };
  if (code === PEER_KEY || code === KEY_REFUSED) return true;
  return isKeyRefusal(cause, depth + 1);
}

/**
 * The option of each TLS server of jr2's own wires (ADR-0058): it keeps no session, so none can be
 * resumed. With no such option, a ticket holds the whole session, the client's certificate too, and
 * a later connection that sends it proves no key.
 */
export const KEEP_NO_SESSION = { secureOptions: constants.SSL_OP_NO_TICKET } as const;

/**
 * The options of a TLS server that serves `own` and accepts only a client that proves `peerKey`.
 * For `tls.createServer`, or for the secure context of one server name.
 */
export function pinnedServerOptions(own: KeyCert, peerKey: string): TlsOptions {
  return {
    key: own.keyPem,
    cert: own.certPem,
    ca: [anchorFor(peerKey)],
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ...KEEP_NO_SESSION,
  };
}

/**
 * Did the client of this server socket prove `peerKey`, on a full TLS 1.3 handshake? Call it before
 * the socket's first byte is read. False for anything else, so the caller destroys the socket.
 */
export function peerProved(socket: TLSSocket, peerKey: string): boolean {
  try {
    if (!socket.authorized || socket.isSessionReused() || socket.getProtocol() !== "TLSv1.3") return false;
    return certKey(socket.getPeerX509Certificate()) === peerKey;
  } catch {
    return false;
  }
}

export type PinnedDialOptions = {
  /** This side's key and certificate. */
  own: KeyCert;
  /** The key that the server must prove. */
  peerKey: string;
  /** The TLS server name: the placement, when the server chooses its key by it. */
  servername?: string;
  /** How long the handshake may take. Default `PINNED_HANDSHAKE_MS`. */
  handshakeMs?: number;
  signal?: AbortSignal;
};

/** The client sockets whose server sent a ticket message: it took this side's key. */
const ticketed = new WeakSet<TLSSocket>();
/** The client sockets that got a TLS alert after the handshake, and its code. */
const alerted = new WeakMap<TLSSocket, string>();

/** A connection ended before the first byte of an answer: did the server refuse this side's key?
 * `noTicket`: the server sends no ticket message, so only its alert says so (see the file's head). */
function keyRefused(socket: TLSSocket, noTicket: boolean): boolean {
  return !ticketed.has(socket) && (!noTicket || alerted.has(socket));
}

/**
 * Make a TLS 1.3 connection over `socket` (connected or connecting), and resolve when the server
 * proved the pinned key. Whether the server took this side's key is known later
 * (`pinnedFetch` says it). Rejects with a `KeyRefusal` for a key refusal,
 * and otherwise with the error of the transport. The socket is destroyed on each rejection.
 */
export function dialPinned(socket: Duplex, opts: PinnedDialOptions): Promise<TLSSocket> {
  const { peerKey, ...rest } = opts;
  return dial(socket, rest, peerKey);
}

/**
 * Make a TLS 1.3 connection over `socket` to a peer whose key this side does NOT trust: the pod of a
 * function (ADR-0058). This side proves its key, and reads nothing from the certificate of the peer.
 * So the caller sends nothing before the peer gave the value that names it. It sends no session and
 * no early data.
 */
export function dialUnproven(socket: Duplex, opts: Omit<PinnedDialOptions, "peerKey">): Promise<TLSSocket> {
  return dial(socket, opts, undefined);
}

/** The dial of both forms. `peerKey` undefined: the key of the peer is not trusted, so none is checked. */
function dial(
  socket: Duplex,
  opts: Omit<PinnedDialOptions, "peerKey">,
  peerKey: string | undefined,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    const signal = opts.signal;
    if (signal?.aborted) {
      socket.destroy();
      reject(signal.reason);
      return;
    }
    let wrongKey: string | undefined;
    const tls = tlsConnect({
      socket,
      key: opts.own.keyPem,
      cert: opts.own.certPem,
      ...(peerKey === undefined
        ? { rejectUnauthorized: false }
        : { ca: [anchorFor(peerKey)], rejectUnauthorized: true }),
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ...(opts.servername !== undefined ? { servername: opts.servername } : {}),
      // OpenSSL's check took the certificate (the anchor): compare the key again, and read no name.
      checkServerIdentity: (_host: string, cert: PeerCertificate) => {
        const key = certKey(cert.raw);
        if (peerKey === undefined || key === peerKey) return undefined;
        wrongKey = key ?? "none";
        return new KeyRefusal(PEER_KEY, "the peer proved another key than the pinned one (ADR-0058)");
      },
    });
    let secure = false;
    let done = false;
    const finish = (err: Error | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err === undefined) {
        resolve(tls);
        return;
      }
      tls.destroy();
      socket.destroy();
      reject(err);
    };
    const onAbort = () => finish(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () =>
        finish(
          Object.assign(new Error(`no TLS handshake in ${opts.handshakeMs ?? PINNED_HANDSHAKE_MS}ms`), {
            code: "ETIMEDOUT",
          }),
        ),
      opts.handshakeMs ?? PINNED_HANDSHAKE_MS,
    );
    tls.once("secureConnect", () => {
      secure = true;
      finish(undefined);
    });
    // The session itself is dropped here: no client of jr2 keeps one (ADR-0058).
    tls.on("session", () => ticketed.add(tls));
    // `on`, not `once`: a destroyed stream can say a second error, and none may go uncaught.
    tls.on("error", (err: NodeJS.ErrnoException) => {
      if (wrongKey !== undefined) return finish(new KeyRefusal(PEER_KEY, err.message));
      // An alert of the server after the client's handshake ended: the caller has the socket.
      if (secure && /ALERT/.test(err.code ?? "")) alerted.set(tls, err.code!);
      // A certificate that the pinned key did not sign: the server is not the pinned peer.
      if (!secure && isVerifyFailure(err)) {
        return finish(new KeyRefusal(PEER_KEY, `the peer's certificate is not of the pinned key: ${err.code}`));
      }
      finish(err);
    });
    tls.once("close", () =>
      finish(Object.assign(new Error("the connection ended in the TLS handshake"), { code: "ECONNRESET" })),
    );
  });
}

/** The errors of OpenSSL's check of a server's certificate (node's `authorizationError` codes). */
function isVerifyFailure(err: NodeJS.ErrnoException): boolean {
  return (
    err instanceof KeyRefusal ||
    /CERT|SELF_SIGNED|UNABLE_TO|SIGNATURE/.test(err.code ?? "") ||
    /certificate|signature/i.test(err.message)
  );
}

/** The statuses whose response has no body: a `Response` refuses one. */
const NULL_BODY = new Set([101, 204, 205, 304]);

export type PinnedFetchOptions = {
  own: KeyCert;
  /** The key that the server must prove; a function when it is read for each request (a seam). */
  peerKey: string | (() => string | Promise<string>);
  /** The TLS server name. Default: none. */
  servername?: string;
  /** The server sends no ticket message (the Effector, a Go server), so a connection that ends with
   * no answer and no TLS alert is an error of the transport and no key refusal. Default: false. */
  noTicket?: boolean;
  /** Makes the TCP connection. Injectable for socket-free tests. Default: `net.createConnection`. */
  connect?: (host: string, port: number) => Duplex;
  connectMs?: number;
  handshakeMs?: number;
  idleMs?: number;
};

/**
 * A `fetch` over pinned mutual TLS, one connection for each request. The URL is `https:`; its host
 * and port are where to connect. It answers as the global `fetch` does: a `Response` for every
 * HTTP status, and on a transport failure a `TypeError("fetch failed")` whose `cause` is the error.
 * A TCP connect that fails or runs out of time has `syscall: "connect"`: no byte of the request
 * left. A key refusal is a `KeyRefusal` cause (`isKeyRefusal`). A body is a string, bytes (a
 * `Uint8Array`) or a `ReadableStream`; a string and bytes go with their length.
 */
export function pinnedFetch(opts: PinnedFetchOptions): typeof globalThis.fetch {
  const connectMs = opts.connectMs ?? PINNED_CONNECT_MS;
  const idleMs = opts.idleMs ?? PINNED_IDLE_MS;
  const connect =
    opts.connect ?? ((host: string, port: number) => net.createConnection({ host, port }) as unknown as Duplex);
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new TypeError("pinnedFetch takes a string or a URL, not a Request");
    }
    const url = new URL(input);
    if (url.protocol !== "https:") throw new TypeError(`a pinned request goes over TLS, not to ${url.origin}`);
    const body = init.body ?? undefined;
    if (
      body !== undefined &&
      typeof body !== "string" &&
      !(body instanceof Uint8Array) &&
      !(body instanceof ReadableStream)
    ) {
      throw new TypeError("pinnedFetch sends a string, bytes or a ReadableStream body only");
    }
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const port = Number(url.port || 443);
    let socket: TLSSocket;
    try {
      // No key, or a value that is no key, is a refusal: this side trusts no other key, so each
      // retry would be refused the same way (ADR-0058). It is said before any connection.
      const given = typeof opts.peerKey === "string" ? opts.peerKey : await opts.peerKey();
      const peerKey = parseRawKey(given);
      if (peerKey === undefined) {
        throw new KeyRefusal(PEER_KEY, "this side has no valid key of the peer to pin (ADR-0058)");
      }
      const raw = await connected(connect(host, port), host, port, connectMs, signal);
      socket = await dialPinned(raw, {
        own: opts.own,
        peerKey,
        ...(opts.servername !== undefined ? { servername: opts.servername } : {}),
        ...(opts.handshakeMs !== undefined ? { handshakeMs: opts.handshakeMs } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      throw new TypeError("fetch failed", { cause: err });
    }
    return send(socket, url, init, body, idleMs, opts.noTicket ?? false, signal);
  }) as typeof globalThis.fetch;
}

/** Resolve when `socket` is connected; a connect that fails or takes longer than `ms` rejects with
 * `syscall: "connect"`. A socket with no `connecting` flag is taken as connected (a test's pair). */
export function connected(
  socket: Duplex,
  host: string,
  port: number,
  ms: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  const s = socket as Duplex & { connecting?: boolean };
  if (!s.connecting) return Promise.resolve(socket);
  return new Promise<Duplex>((resolve, reject) => {
    const fail = (err: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () =>
        fail(
          Object.assign(new Error(`connect ETIMEDOUT ${host}:${port} (no connection in ${ms}ms)`), {
            code: "ETIMEDOUT",
            syscall: "connect",
          }),
        ),
      ms,
    );
    socket.once("error", fail);
    socket.once("connect", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("error", fail);
      resolve(socket);
    });
  });
}

/** One HTTP/1.1 request on a secure socket, and its `Response`. */
function send(
  socket: TLSSocket,
  url: URL,
  init: RequestInit,
  body: string | Uint8Array | ReadableStream<Uint8Array> | undefined,
  idleMs: number,
  noTicket: boolean,
  signal: AbortSignal | undefined,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => (headers[name] = value));
    if (body !== undefined && !(body instanceof ReadableStream))
      headers["content-length"] = String(Buffer.byteLength(body));
    let response: IncomingMessage | undefined;
    const req = request({
      method: init.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      headers: { host: url.host, ...headers },
      createConnection: (_args: ClientRequestArgs) => socket,
    });
    socket.setTimeout(idleMs, () => {
      const err = Object.assign(new Error(`no answer from ${url.host} in ${idleMs}ms`), { code: "ETIMEDOUT" });
      if (response) response.destroy(err);
      req.destroy(err);
    });
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error("aborted");
      if (response) response.destroy(reason);
      req.destroy(reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err: NodeJS.ErrnoException) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(signal.reason);
      else if (response === undefined && keyRefused(socket, noTicket)) {
        reject(
          new TypeError("fetch failed", {
            cause: new KeyRefusal(
              KEY_REFUSED,
              `the peer ended the connection before it took this side's key (${alerted.get(socket) ?? err.code ?? err.message}) (ADR-0058)`,
            ),
          }),
        );
      } else reject(new TypeError("fetch failed", { cause: err }));
    });
    req.on("response", (res) => {
      response = res;
      const out = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const v of Array.isArray(value) ? value : [value]) out.append(name, v);
      }
      const status = res.statusCode ?? 0;
      res.on("close", () => {
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
      });
      if (NULL_BODY.has(status)) res.resume();
      try {
        resolve(
          new Response(NULL_BODY.has(status) ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            statusText: res.statusMessage ?? "",
            headers: out,
          }),
        );
      } catch (err) {
        res.destroy();
        reject(new TypeError("fetch failed", { cause: err }));
      }
    });
    if (!(body instanceof ReadableStream)) {
      req.end(body);
      return;
    }
    const source = Readable.fromWeb(body as never);
    source.once("error", (err) => req.destroy(err));
    req.once("close", () => source.destroy());
    source.pipe(req);
  });
}
