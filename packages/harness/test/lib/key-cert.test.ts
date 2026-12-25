// A certificate that only carries a key (ADR-0058): the DER that key-cert.ts writes by hand is a
// certificate that node parses, that carries the key, that its own key signed, and that a TLS 1.3
// server serves.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { X509Certificate } from "node:crypto";
import { connect, createServer, type TLSSocket } from "node:tls";
import type { AddressInfo } from "node:net";
import { makeKeyCert } from "../../src/lib/key-cert.ts";

test("the certificate parses, carries the key, and its own key signed it", () => {
  // The issuer is the name of the anchor that a peer makes from the pinned key (`anchorFor`), so
  // that OpenSSL can refuse another key in the handshake. Before the mutual TLS of ADR-0058 the
  // issuer was the subject, CN=jr2.
  const kc = makeKeyCert();
  const cert = new X509Certificate(kc.certPem);
  assert.equal(cert.publicKey.asymmetricKeyType, "ed25519");
  const raw = cert.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  assert.equal(raw.toString("base64"), kc.publicKey);
  assert.equal(Buffer.from(kc.publicKey, "base64").length, 32);
  assert.ok(cert.verify(cert.publicKey), "self-signed");
  assert.ok(cert.checkPrivateKey(kc.privateKey));
  assert.equal(cert.subject, "CN=jr2");
  assert.equal(cert.issuer, "CN=jr2 key");
  // Two calls give two keys and two serials.
  const other = makeKeyCert();
  assert.notEqual(other.publicKey, kc.publicKey);
  assert.notEqual(new X509Certificate(other.certPem).serialNumber, cert.serialNumber);
});

test("a TLS 1.3 server serves with it, and the client sees the key", async () => {
  const kc = makeKeyCert();
  const server = createServer({ key: kc.keyPem, cert: kc.certPem, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" }, (s) =>
    s.end("hello\n"),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const client: TLSSocket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false });
  await once(client, "secureConnect");
  assert.equal(client.getProtocol(), "TLSv1.3");
  const peer = client.getPeerX509Certificate();
  assert.ok(peer);
  assert.equal(peer.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64"), kc.publicKey);
  let got = "";
  for await (const chunk of client) got += String(chunk);
  assert.equal(got, "hello\n");
  server.close();
});
