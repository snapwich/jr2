// The wires of a Harness in a Custodian (ADR-0058, ADR-0013, ADR-0076): what `custodian-main.ts`
// starts when `JR2_PLACEMENT` is set.
//
//   - The Harness's key pair (`keptKey`): made at the first start of the container and kept in
//     `JR2_KEY_DIR`, a memory volume that only this container mounts, so a restart of the container
//     keeps the key and a new pod has a new one. The Instance Harness makes no key: `jr2 up` gives
//     it one in a Secret, at the same place.
//   - `GET :8080/keys` (`serveKeys`), by plain HTTP, where the operator reads the public key. A
//     public key is no secret; every other request there is 404.
//   - The Orchestrator's listener on 8443 (`serveOrchestrator`): TLS 1.3, where the client must
//     prove `JR2_ORCHESTRATOR_KEY`. A handshake that does not prove it ends before any route is
//     read: no 401, no 404, no body ("Every route is gated, and the gate runs first").
//   - `/healthz` on loopback alone (`serveHealth`): it says that the wire serves, and nothing else.
//   - The Harness's calls to the Orchestrator for an Agent (`orchestratorReach`): to
//     `JR2_ORCHESTRATOR_ADDR`, TLS 1.3, the placement as the server name, this key as the client
//     certificate, and the Orchestrator's key pinned. The key is the credential.

import { logLine } from "@jr2/agent-protocol/log-line";
import { createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, readSync, renameSync, writeSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import { getRequestListener } from "@hono/node-server";
import { keyCertOf, parseRawKey, type KeyCert } from "@jr2/agent-protocol/key-cert";
import { peerProved, pinnedFetch, pinnedServerOptions } from "@jr2/agent-protocol/pinned-tls";
import type { MenuReach } from "../turn/menu.ts";
import { spareLands } from "./serve.ts";

/** The placement of the Instance Custodian (ADR-0058). */
export const INSTANCE_PLACEMENT = "instance";
/** The port where the operator reads the public key, by plain HTTP. */
export const KEYS_PORT = 8080;
/** The port where the Orchestrator dials the Harness, with mutual TLS. */
export const ORCHESTRATOR_PORT = 8443;
/** The port where the guest agent dials the Harness (ADR-0084). */
export const GUEST_PORT = 7443;
/** The loopback port of `/healthz`. */
export const HEALTH_PORT = 8079;
/** The file of the key pair in `JR2_KEY_DIR`. */
export const KEY_FILE = "harness.key";
/** The longest key file that is read: a PKCS#8 PEM of an Ed25519 key is about 120 bytes. */
const MAX_KEY_FILE = 4096;
/** How long the handshake and the check of a connection to 8443 may take. */
const HANDSHAKE_MS = 10_000;

/** The env of a Harness in a Custodian, checked. */
export type CustodianEnv = {
  /** The Workspace object's name, or `instance`. */
  placement: string;
  /** The Orchestrator's public key for this placement, raw 32 bytes, base64. */
  orchestratorKey: string;
  /** `host:port` of the Orchestrator's listener for Harnesses. */
  orchestratorAddr: string;
  /**
   * The value that the guest agent gives to this Harness: the operator derives it from the Workspace
   * object's value for the Harness alone, and the Effector's listener accepts another (ADR-0084).
   * Absent for `instance`.
   */
  guestValue?: string;
  /** The memory volume where the key pair is kept. */
  keyDir: string;
  /** The Sandbox's Size, as the Briefing states it. */
  sandboxCpus?: string;
  sandboxMemory?: string;
};

/**
 * The Custodian env, or undefined when `JR2_PLACEMENT` is not set (the old pod composition). Throws
 * one line for a value that is missing or wrong: a Harness that cannot check the Orchestrator's key
 * must not serve (ADR-0058, "The Harness requires the Orchestrator's public key at boot").
 */
export function custodianEnvOf(env: Readonly<Record<string, string | undefined>>): CustodianEnv | undefined {
  const placement = env.JR2_PLACEMENT;
  if (placement === undefined || placement === "") return undefined;
  if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(placement) || placement.length > 253) {
    throw new Error(`JR2_PLACEMENT ${JSON.stringify(placement)} is not a Workspace object's name or \`instance\``);
  }
  const orchestratorKey = parseRawKey(env.JR2_ORCHESTRATOR_KEY);
  if (orchestratorKey === undefined) {
    throw new Error(
      "JR2_ORCHESTRATOR_KEY is not set, or it is not 32 raw bytes in base64: the Harness cannot check the " +
        "Orchestrator's key, and a wire it cannot check lets any pod that reaches it drive its conversations (ADR-0058)",
    );
  }
  const orchestratorAddr = env.JR2_ORCHESTRATOR_ADDR ?? "";
  if (!/^[A-Za-z0-9.-]+:[0-9]{1,5}$/.test(orchestratorAddr)) {
    throw new Error(`JR2_ORCHESTRATOR_ADDR ${JSON.stringify(orchestratorAddr)} is not host:port (ADR-0058)`);
  }
  const keyDir = env.JR2_KEY_DIR ?? "";
  if (!keyDir.startsWith("/")) {
    throw new Error("JR2_KEY_DIR is not set to an absolute path: the Harness has no place to keep its key (ADR-0058)");
  }
  const guestValue = env.JR2_GUEST_VALUE || undefined;
  if (placement !== INSTANCE_PLACEMENT && guestValue === undefined) {
    throw new Error(
      "JR2_GUEST_VALUE is not set: the Harness of a Sandbox's Custodian cannot know its guest agent (ADR-0084)",
    );
  }
  return {
    placement,
    orchestratorKey,
    orchestratorAddr,
    keyDir,
    ...(guestValue !== undefined && placement !== INSTANCE_PLACEMENT ? { guestValue } : {}),
    ...(env.JR2_SANDBOX_CPUS ? { sandboxCpus: env.JR2_SANDBOX_CPUS } : {}),
    ...(env.JR2_SANDBOX_MEMORY ? { sandboxMemory: env.JR2_SANDBOX_MEMORY } : {}),
  };
}

/** The ports of a Harness in a Custodian. */
export type CustodianPorts = { keys: number; health: number; orchestrator: number; guest: number };

/**
 * The ports where a Harness in a Custodian listens: the names that every part of jr2 shares, unless
 * `JR2_TEST_PORTS` gives four others as `keys,health,orchestrator,guest` (0 is a port that the
 * kernel gives). Only a test sets it, so that a test of the composition does not take the ports of
 * another process on its host; the operator never writes it. Throws one line for a value that is
 * not four ports.
 */
export function custodianPortsOf(env: Readonly<Record<string, string | undefined>>): CustodianPorts {
  const given = env.JR2_TEST_PORTS;
  if (given === undefined || given === "") {
    return { keys: KEYS_PORT, health: HEALTH_PORT, orchestrator: ORCHESTRATOR_PORT, guest: GUEST_PORT };
  }
  const parts = given.length <= 64 ? given.split(",") : [];
  const ports = parts.map((p) => (/^[0-9]{1,5}$/.test(p) ? Number(p) : NaN));
  if (ports.length !== 4 || ports.some((p) => !(p >= 0 && p <= 65535))) {
    throw new Error("JR2_TEST_PORTS is not four ports as keys,health,orchestrator,guest");
  }
  const [keys, health, orchestrator, guest] = ports as [number, number, number, number];
  return { keys, health, orchestrator, guest };
}

/**
 * The Harness's key pair, kept in `dir` (ADR-0058). With `make`, a first start makes it and writes
 * it with mode 0600, by a new file and a rename, so a start that dies in the write leaves no half
 * key; a later start reads the same key. Without `make` (the Instance Harness, whose key `jr2 up`
 * gives), a missing key throws. A file that is not one Ed25519 private key throws: a key that
 * changed under a live Custodian would be refused by the Orchestrator, so the start fails loudly.
 */
export function keptKey(dir: string, opts: { make: boolean }): KeyCert {
  const path = join(dir, KEY_FILE);
  let text: string | undefined;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buf = Buffer.alloc(MAX_KEY_FILE + 1);
      let n = 0;
      for (;;) {
        const got = readSync(fd, buf, n, buf.length - n, null);
        if (got === 0) break;
        n += got;
        if (n > MAX_KEY_FILE) throw new Error(`${path} is larger than a key`);
      }
      text = buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (text !== undefined) {
    const key = createPrivateKey(text);
    if (key.asymmetricKeyType !== "ed25519") throw new Error(`${path} is not an Ed25519 private key (ADR-0058)`);
    return keyCertOf(key);
  }
  if (!opts.make) {
    throw new Error(`no key at ${path}: the Instance Harness is given its key, and makes none (ADR-0058)`);
  }
  const made = keyCertOf(createPrivateKey(generateEd25519Pem()));
  const tmp = join(dir, `.${KEY_FILE}.${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, made.keyPem);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  return made;
}

function generateEd25519Pem(): string {
  return generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

/** A server that listens, and its close. */
export type Listening = { address: AddressInfo; close: () => Promise<void> };

function listen(server: HttpServer | TlsServer, port: number, host: string): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server.address() as AddressInfo);
    });
  });
}

/** `GET /keys` → `{"harness":"<key>"}`, by plain HTTP; each other request is 404, with no body read. */
export async function serveKeys(publicKey: string, opts: { port?: number; host?: string } = {}): Promise<Listening> {
  const body = JSON.stringify({ harness: publicKey });
  const server = createHttpServer(
    { requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8 * 1024 },
    (req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "GET" && path === "/keys") {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          connection: "close",
        });
        res.end(body);
      } else {
        res.writeHead(404, { "content-length": 0, connection: "close" });
        res.end();
      }
      req.resume();
    },
  );
  server.maxConnections = 64;
  const address = await listen(server, opts.port ?? KEYS_PORT, opts.host ?? "0.0.0.0");
  return { address, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** `GET /healthz` on loopback: 204 when `ready()`, else 503. Nothing else is served there. */
export async function serveHealth(ready: () => boolean, opts: { port?: number } = {}): Promise<Listening> {
  const server = createHttpServer(
    { requestTimeout: 5_000, headersTimeout: 5_000, maxHeaderSize: 4 * 1024 },
    (req, res) => {
      const path = (req.url ?? "").split("?")[0];
      const status = req.method === "GET" && path === "/healthz" ? (ready() ? 204 : 503) : 404;
      res.writeHead(status, { "content-length": 0, connection: "close" });
      res.end();
      req.resume();
    },
  );
  server.maxConnections = 16;
  const address = await listen(server, opts.port ?? HEALTH_PORT, "127.0.0.1");
  return { address, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

export type OrchestratorListenerOptions = {
  /** The Harness's key pair. */
  own: KeyCert;
  /** The Orchestrator's key for this placement: the only client that is served. */
  orchestratorKey: string;
  /** The Harness's app (`harnessServer(...).app.fetch`). Reached only after the check. */
  fetch: (request: Request) => Response | Promise<Response>;
  port?: number;
  host?: string;
  log?: (line: string) => void;
  /** How long a close waits for the answers that are open, in ms: 1 s by default. */
  flushMs?: number;
};

/** The TLS server of 8443 and the HTTP server that its good connections go to, unlistened: a test
 * hands it connections. */
export function orchestratorListener(opts: Omit<OrchestratorListenerOptions, "port" | "host">): {
  tls: TlsServer;
  http: HttpServer;
} {
  const log = opts.log ?? ((line: string) => console.error(line));
  const tls = createTlsServer({
    ...pinnedServerOptions(opts.own, opts.orchestratorKey),
    handshakeTimeout: HANDSHAKE_MS,
  });
  tls.maxConnections = 256;
  // A refused handshake is told nothing, and its socket goes.
  tls.on("tlsClientError", (_err, socket) => socket.destroy());
  const http = createHttpServer(getRequestListener((request: Request) => opts.fetch(request)));
  spareLands(http);
  tls.on("secureConnection", (socket: TLSSocket) => {
    // The second check, before the HTTP parser reads a byte (ADR-0058).
    if (!peerProved(socket, opts.orchestratorKey)) {
      log(
        logLine("harness", [
          ["action", "refuse"],
          ["listener", "orchestrator"],
          ["msg", "a connection did not prove the Orchestrator's key: it is closed (ADR-0058)"],
        ]),
      );
      socket.destroy();
      return;
    }
    http.emit("connection", socket);
  });
  return { tls, http };
}

/** Serve the Harness's app to the Orchestrator alone, on 8443. */
export async function serveOrchestrator(opts: OrchestratorListenerOptions): Promise<Listening & { http: HttpServer }> {
  const { tls, http } = orchestratorListener(opts);
  // The HTTP server never listens, so Node does not track its connections, and its
  // `closeIdleConnections` and `closeAllConnections` close none. So they are tracked here.
  const open = new Set<Socket>();
  const answering = new Set<Socket>();
  let closing = false;
  tls.on("connection", (socket: Socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
  });
  const proved = new Set<Socket>();
  tls.on("secureConnection", (socket: TLSSocket) => {
    proved.add(socket);
    socket.once("close", () => proved.delete(socket));
  });
  http.on("request", (req: IncomingMessage, res: ServerResponse) => {
    answering.add(req.socket);
    res.once("close", () => {
      answering.delete(req.socket);
      if (closing) req.socket.destroy();
    });
  });
  const address = await listen(tls, opts.port ?? ORCHESTRATOR_PORT, opts.host ?? "0.0.0.0");
  return {
    address,
    http,
    // An idle connection goes at once. One with an open answer has `flushMs`: a parked long-poll of
    // the Orchestrator lasts up to 25 s, and to cut it loses nothing, because the Orchestrator reads
    // again from its offset (ADR-0021, `serveHarness`).
    close: () =>
      new Promise((resolve) => {
        closing = true;
        const flush = setTimeout(() => {
          for (const socket of open) socket.destroy();
        }, opts.flushMs ?? 1000);
        tls.close(() => {
          clearTimeout(flush);
          resolve();
        });
        for (const socket of proved) if (!answering.has(socket)) socket.destroy();
      }),
  };
}

/**
 * Where the Harness sends its calls for an Agent (ADR-0013): the Orchestrator's listener for
 * Harnesses, over mutual TLS with this placement as the server name. No token: the key is the
 * credential, and the Orchestrator takes no bearer on that listener.
 */
export function orchestratorReach(opts: {
  own: KeyCert;
  orchestratorKey: string;
  orchestratorAddr: string;
  placement: string;
  connect?: (host: string, port: number) => import("node:stream").Duplex;
}): MenuReach {
  return {
    url: `https://${opts.orchestratorAddr}`,
    fetch: pinnedFetch({
      own: opts.own,
      peerKey: opts.orchestratorKey,
      servername: opts.placement,
      ...(opts.connect ? { connect: opts.connect } : {}),
    }),
  };
}
