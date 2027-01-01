// The second layer of the mutual TLS (ADR-0058): what each side checks after OpenSSL accepted the
// certificate against the anchor. Each peer here passes the anchor or comes with an old protocol or an
// old session, so only that check refuses it. The refusal of another key in the handshake is in
// the tests of the two wires (`custodian-wire.test.ts` of the Harness, `harness-listener.test.ts` of
// the Orchestrator).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { connect, createServer, type ConnectionOptions, type TLSSocket, type TlsOptions } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anchorFor, makeKeyCert, type KeyCert } from "../src/key-cert.ts";
import {
  dialPinned,
  dialUnproven,
  isKeyRefusal,
  KEY_REFUSED,
  KeyRefusal,
  PEER_KEY,
  peerProved,
  pinnedFetch,
  pinnedServerOptions,
} from "../src/pinned-tls.ts";

/** The certificate of `carried`, signed by `signer`: the anchor of `signer`'s key accepts it, and it carries another key. */
function signedByAnother(carried: KeyCert, signer: KeyCert): KeyCert {
  const der = Buffer.from(carried.certPem.replace(/-----[^-]+-----|\s/g, ""), "base64");
  /** The bytes of the header of the DER value at `at`, and of its content. */
  const sizes = (at: number): [number, number] => {
    const first = der[at + 1]!;
    if (first < 0x80) return [2, first];
    return [2 + (first & 0x7f), der.readUIntBE(at + 2, first & 0x7f)];
  };
  const [start] = sizes(0);
  const [header, content] = sizes(start);
  // The signature is the last 64 bytes (Ed25519) of the certificate.
  sign(null, der.subarray(start, start + header + content), signer.privateKey).copy(der, der.length - 64);
  return { ...carried, certPem: `-----BEGIN CERTIFICATE-----\n${der.toString("base64")}\n-----END CERTIFICATE-----\n` };
}

type Seen = { proved: boolean; authorized: boolean; reused: boolean; protocol: string | null };

/** A server that says of each connection what `peerProved` says, and what the socket is. */
async function serve(t: TestContext, options: TlsOptions, peerKey: string) {
  const seen: Seen[] = [];
  const open = new Set<TLSSocket>();
  const server = createServer(options, (socket) => {
    open.add(socket);
    socket.on("error", () => {});
    seen.push({
      proved: peerProved(socket, peerKey),
      authorized: socket.authorized,
      reused: socket.isSessionReused(),
      protocol: socket.getProtocol(),
    });
    socket.end("hello\n");
  });
  server.on("tlsClientError", () => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // A connection that a failed test left open must not hold the run.
  t.after(() => {
    server.close();
    for (const socket of open) socket.destroy();
  });
  return { seen, port: (server.address() as AddressInfo).port };
}

/** Connect with no check of the server, read to the end, and give what came and the session that the server sent. */
async function visit(
  port: number,
  { write, ...options }: ConnectionOptions & { write?: string },
): Promise<{ session?: Buffer; error?: Error; got: string }> {
  const client: TLSSocket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ...options });
  let session: Buffer | undefined;
  let error: Error | undefined;
  let got = "";
  client.on("data", (d: Buffer) => (got += d.toString("latin1")));
  if (write !== undefined) client.write(write);
  client.on("session", (s) => (session = s));
  client.on("error", (err) => (error = err));
  await new Promise((resolve) => client.once("close", resolve));
  return { got, ...(session ? { session } : {}), ...(error ? { error } : {}) };
}

const identity = (kc: KeyCert) => ({ key: kc.keyPem, cert: kc.certPem });

/** The options of `pinnedServerOptions`, with TLS 1.2 permitted or alone. */
const oldServer = (own: KeyCert, peerKey: string, maxVersion: "TLSv1.2" | "TLSv1.3"): TlsOptions => ({
  ...pinnedServerOptions(own, peerKey),
  minVersion: "TLSv1.2",
  maxVersion,
});

test("the server refuses a client whose certificate the pinned key signed and that carries another key", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const { seen, port } = await serve(t, pinnedServerOptions(own, pinned.publicKey), pinned.publicKey);
  await visit(port, identity(pinned));
  await visit(port, identity(signedByAnother(makeKeyCert(), pinned)));
  assert.deepEqual(
    seen.map(({ proved, authorized }) => ({ proved, authorized })),
    [
      { proved: true, authorized: true },
      { proved: false, authorized: true },
    ],
    "OpenSSL takes both, and the comparison of the key takes the first alone",
  );
});

test("the client refuses a server whose certificate the pinned key signed and that carries another key", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const dial = async (port: number) => {
    const socket = await dialPinned(tcpConnect({ host: "127.0.0.1", port }), { own, peerKey: pinned.publicKey });
    socket.destroy();
  };
  const good = await serve(t, pinnedServerOptions(pinned, own.publicKey), own.publicKey);
  await dial(good.port);
  const other = signedByAnother(makeKeyCert(), pinned);
  const bad = await serve(t, pinnedServerOptions(other, own.publicKey), own.publicKey);
  await assert.rejects(dial(bad.port), (err) => err instanceof KeyRefusal && err.code === PEER_KEY);
  // The certificate is good for OpenSSL: with no comparison of the key, a client accepts it.
  const client = connect({
    host: "127.0.0.1",
    port: bad.port,
    ...identity(own),
    ca: [anchorFor(pinned.publicKey)],
    checkServerIdentity: () => undefined,
  });
  await once(client, "secureConnect");
  assert.equal(client.authorized, true);
  client.destroy();
});

test("the server refuses TLS 1.2: in the handshake, and again after it", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const old = { ...identity(pinned), maxVersion: "TLSv1.2" } as const;
  const strict = await serve(t, pinnedServerOptions(own, pinned.publicKey), pinned.publicKey);
  assert.ok((await visit(strict.port, old)).error, "the handshake fails");
  assert.deepEqual(strict.seen, []);
  // A server that permits TLS 1.2: the same client is authorized, and `peerProved` refuses it.
  const lax = await serve(t, oldServer(own, pinned.publicKey, "TLSv1.3"), pinned.publicKey);
  await visit(lax.port, old);
  assert.deepEqual(lax.seen, [{ proved: false, authorized: true, reused: false, protocol: "TLSv1.2" }]);
});

test("the client refuses a server that has TLS 1.2 alone", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const { seen, port } = await serve(t, oldServer(pinned, own.publicKey, "TLSv1.2"), own.publicKey);
  await assert.rejects(dialPinned(tcpConnect({ host: "127.0.0.1", port }), { own, peerKey: pinned.publicKey }));
  assert.deepEqual(seen, []);
});

test("a dialer with a kept session and no key gets no answer: the handshake never ends", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const { seen, port } = await serve(t, pinnedServerOptions(own, pinned.publicKey), pinned.publicKey);
  const { session } = await visit(port, identity(pinned));
  const { error, got } = await visit(port, { session: session ?? assert.fail("node sends its ticket messages") });
  assert.equal(got, "", "no byte of an answer");
  assert.match((error as NodeJS.ErrnoException | undefined)?.code ?? "", /ALERT_CERTIFICATE_REQUIRED/);
  // The kept session opens nothing, so the dialer with the key makes a full handshake and proves it.
  await visit(port, { ...identity(pinned), session });
  const good = { proved: true, authorized: true, reused: false, protocol: "TLSv1.3" };
  assert.deepEqual(seen, [good, good], "the connection with no key never came to the gate");
});

test("the gate refuses a resumed session also on a server that keeps sessions", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const keeps = { ...pinnedServerOptions(own, pinned.publicKey), secureOptions: 0 };
  const { seen, port } = await serve(t, keeps, pinned.publicKey);
  const { session } = await visit(port, identity(pinned));
  assert.ok(session, "the server sent a ticket");
  await visit(port, { session });
  assert.deepEqual(seen, [
    { proved: true, authorized: true, reused: false, protocol: "TLSv1.3" },
    { proved: false, authorized: true, reused: true, protocol: "TLSv1.3" },
  ]);
});

test("a dialer sends no session to a server that gives one", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const keeps = { ...pinnedServerOptions(pinned, own.publicKey), secureOptions: 0 };
  const { seen, port } = await serve(t, keeps, own.publicKey);
  for (let i = 0; i < 2; i++) {
    const socket = await dialPinned(tcpConnect({ host: "127.0.0.1", port }), { own, peerKey: pinned.publicKey });
    socket.resume();
    await once(socket, "close");
  }
  assert.deepEqual(
    seen.map(({ proved, reused }) => ({ proved, reused })),
    [
      { proved: true, reused: false },
      { proved: true, reused: false },
    ],
  );
});

// The Effector is a Go server, which sends no ticket message. Node can be told so only by the
// configuration of OpenSSL, which it reads at its start, so this server is a process of its own.
const SILENT_SERVER = `
import { createServer } from "node:tls";
import { pinnedServerOptions } from ${JSON.stringify(new URL("../src/pinned-tls.ts", import.meta.url).href)};
const { own, peerKey } = JSON.parse(process.env.SERVER);
// It takes the key, reads the request and dies with no answer.
const server = createServer(pinnedServerOptions(own, peerKey), (s) => { s.on("error", () => {}); s.once("data", () => s.destroy()); });
server.on("tlsClientError", (_e, s) => s.destroy());
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

test("a server that sends no ticket: its alert is a key refusal, and a server that dies with no alert is not", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const dir = mkdtempSync(join(tmpdir(), "jr2-no-ticket-"));
  const conf = join(dir, "openssl.cnf");
  writeFileSync(conf, "nodejs_conf = a\n[a]\nssl_conf = b\n[b]\nsystem_default = c\n[c]\nNumTickets = 0\n");
  const child = spawn(
    process.execPath,
    [`--openssl-config=${conf}`, "--input-type=module-typescript", "-e", SILENT_SERVER],
    {
      env: { ...process.env, SERVER: JSON.stringify({ own: pinned, peerKey: own.publicKey }) },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const port = Number(String((await once(child.stdout, "data"))[0]));
  // The premise: this server gives no session.
  assert.equal((await visit(port, { ...identity(own), write: "x" })).session, undefined);
  const post = (kc: KeyCert) =>
    pinnedFetch({ own: kc, peerKey: pinned.publicKey, noTicket: true })(`https://127.0.0.1:${port}/x`, {
      method: "POST",
      body: "{}",
    });
  await assert.rejects(post(own), (err) => {
    assert.equal(isKeyRefusal(err), false, `the server took the key and died: ${String((err as Error).cause)}`);
    return true;
  });
  // A Go server says a refusal of each key with an alert. Node says it with an alert only to a
  // client that shows no certificate, so this client shows none.
  await assert.rejects(post({ ...own, keyPem: undefined!, certPem: undefined! }), (err) => {
    assert.equal((err as { cause?: { code?: string } }).cause?.code, KEY_REFUSED);
    return true;
  });
});

test("a body is a string, bytes or a stream, and each one arrives as it was given", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const got: Array<{ length?: string; body: Buffer }> = [];
  const server = createHttpsServer(pinnedServerOptions(pinned, own.publicKey), async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    got.push({ length: req.headers["content-length"], body: Buffer.concat(parts) });
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const post = async (body: RequestInit["body"]): Promise<void> => {
    const fetch = pinnedFetch({ own, peerKey: pinned.publicKey });
    await (await fetch(`https://127.0.0.1:${port}/x`, { method: "POST", body: body! })).arrayBuffer();
  };
  // Bytes that are no UTF-8, in a view that does not start at the start of its buffer.
  const bytes = Uint8Array.of(1, 0x00, 0xff, 0xfe, 0x80).subarray(1);
  await post("\u00e9");
  await post(bytes);
  await post(new Uint8Array(0));
  await post(new Blob([bytes]).stream());
  assert.deepEqual(got, [
    { length: "2", body: Buffer.from("\u00e9") },
    { length: "4", body: Buffer.from(bytes) },
    { length: "0", body: Buffer.alloc(0) },
    { length: undefined, body: Buffer.from(bytes) },
  ]);
  await assert.rejects(post(new URLSearchParams("a=b")), /string, bytes or a ReadableStream/);
});

test("dialUnproven takes a peer with any key, proves its own, and offers no session to the next connection (ADR-0058)", async (t) => {
  const own = makeKeyCert();
  const { port, seen } = await serve(t, pinnedServerOptions(makeKeyCert(), own.publicKey), own.publicKey);
  for (let n = 0; n < 2; n++) {
    const socket = await dialUnproven(tcpConnect(port, "127.0.0.1"), { own });
    t.after(() => socket.destroy());
    socket.write("x");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(seen, Array(2).fill({ proved: true, authorized: true, reused: false, protocol: "TLSv1.3" }));
});
