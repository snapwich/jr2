// The Orchestrator's key pair for a placement (ADR-0058): the Ed25519 key pair whose seed is
// HMAC-SHA256(signing key, "placement:" + placement). The vectors were checked with OpenSSL's own
// command line: `openssl dgst -sha256 -mac HMAC` for the seed, and `openssl pkey` on the PKCS#8 of
// the seed for the public key.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, sign, verify, createPublicKey } from "node:crypto";
import { isPlacement, placementKey, placementSeed } from "../../src/cluster/placement-key.ts";
import { keyCertOf, keyFromSeed, rawPublicKey } from "@jr2/agent-protocol/key-cert";

const SIGNING = Buffer.from(Array.from({ length: 32 }, (_, i) => i));

test('the vectors: the seed is HMAC-SHA256(signing key, "placement:" + placement), and the key pair is Ed25519 of that seed', () => {
  assert.equal(
    placementSeed(SIGNING, "ws-1").toString("hex"),
    "7216f018169e741a9cb3b981cd742487b4aceeb9b863aca783d4aff49945d76b",
  );
  assert.equal(placementKey(SIGNING, "ws-1").publicKey, "WTI2FNxgB5oa+iwrRK8aM5LarN8vorUilrqkFXq7doY=");
  assert.equal(
    placementSeed(SIGNING, "instance").toString("hex"),
    "42bda48b6ddeef2c9c13f59dbbcffa13b337fd9b9364a2fa28fb0ea27946ccfd",
  );
  assert.equal(placementKey(SIGNING, "instance").publicKey, "G4XAru2AXchDH5r7DGr6LBkt/tsRhf5o/DqN9IG7L+k=");
});

test("the seed to the key is Ed25519 as RFC 8032 says (its test 1)", () => {
  const key = keyFromSeed(Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex"));
  assert.equal(
    Buffer.from(rawPublicKey(key), "base64").toString("hex"),
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  );
});

test("derived, not stored: a new derivation (an Orchestrator restart) gives the same key pair, and it signs", () => {
  const first = placementKey(SIGNING, "ws-1");
  const again = keyCertOf(keyFromSeed(placementSeed(Buffer.from(SIGNING), "ws-1")));
  assert.equal(again.publicKey, first.publicKey);
  const sig = sign(null, Buffer.from("x"), createPrivateKey(again.keyPem));
  assert.ok(verify(null, Buffer.from("x"), createPublicKey(first.keyPem), sig));
});

test("each placement, and each signing key, has its own key", () => {
  const keys = new Set([
    placementKey(SIGNING, "ws-1").publicKey,
    placementKey(SIGNING, "ws-2").publicKey,
    placementKey(SIGNING, "instance").publicKey,
    placementKey(Buffer.alloc(32, 1), "ws-1").publicKey,
  ]);
  assert.equal(keys.size, 4);
});

test("a placement is `instance` or a Workspace object's name; nothing else is derived", () => {
  for (const good of ["instance", "ws-1", "a", "feat-12.x"]) assert.ok(isPlacement(good), good);
  for (const bad of ["", "WS", "-a", "a-", "a/b", "a:b", "x".repeat(254), "a b"]) {
    assert.ok(!isPlacement(bad), bad);
    assert.throws(() => placementKey(SIGNING, bad));
  }
});
