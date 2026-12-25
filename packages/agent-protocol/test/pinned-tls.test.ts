// The second layer of the mutual TLS (ADR-0058): what each side checks after OpenSSL accepted the
// certificate against the anchor. Each peer here passes the anchor or comes with an old protocol or an
// old session, so only that check refuses it. The refusal of another key in the handshake is in
// the tests of the two wires (`custodian-wire.test.ts` of the Harness, `harness-listener.test.ts` of
// the Orchestrator).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { sign } from "node:crypto";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { connect, createServer, type ConnectionOptions, type TLSSocket, type TlsOptions } from "node:tls";
import { anchorFor, makeKeyCert, type KeyCert } from "../src/key-cert.ts";
import { dialPinned, KeyRefusal, PEER_KEY, peerProved, pinnedServerOptions } from "../src/pinned-tls.ts";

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

/** Connect with no check of the server, read to the end, and give the session that the server sent. */
async function visit(port: number, options: ConnectionOptions): Promise<{ session?: Buffer; error?: Error }> {
  const client: TLSSocket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ...options });
  let session: Buffer | undefined;
  let error: Error | undefined;
  client.on("session", (s) => (session = s));
  client.on("error", (err) => (error = err));
  client.resume();
  await new Promise((resolve) => client.once("close", resolve));
  return { ...(session ? { session } : {}), ...(error ? { error } : {}) };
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

test("the server refuses a client that resumes a session, though the session was of the pinned key", async (t) => {
  const own = makeKeyCert();
  const pinned = makeKeyCert();
  const { seen, port } = await serve(t, pinnedServerOptions(own, pinned.publicKey), pinned.publicKey);
  const { session } = await visit(port, identity(pinned));
  assert.ok(session, "the server sent a ticket");
  await visit(port, { ...identity(pinned), session });
  assert.deepEqual(seen, [
    { proved: true, authorized: true, reused: false, protocol: "TLSv1.3" },
    { proved: false, authorized: true, reused: true, protocol: "TLSv1.3" },
  ]);
});
