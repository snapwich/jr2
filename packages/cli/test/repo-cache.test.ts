// The Instance's Repo cache (ADR-0051, ADR-0084): what `jr2 up` applies is the operator's
// `instancecache.Objects` for the same Shape, which `operator/testdata/repo-cache.objects.json` holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import {
  capabilityKeyPublic,
  CAPABILITY_KEY_SECRET,
  newCapabilityKey,
  probeLines,
  repoCacheConfigMap,
  repoCacheObjects,
  repoCacheProbeArgv,
} from "../src/repo-cache.ts";

test("the cache's objects for the golden Shape are operator/testdata/repo-cache.objects.json", async () => {
  // The Shape of goldenShape() in operator/internal/instancecache/objects_golden_test.go.
  const got = repoCacheObjects({
    namespace: "jr2-demo",
    image:
      "ghcr.io/snapwich/jr2-repo-cache:0.10.0@sha256:9999999999999999999999999999999999999999999999999999999999999999",
    labels: { "app.kubernetes.io/part-of": "jr2", "jr2.dev/instance": "demo" },
    storage: "20Gi",
    credentialSecrets: ["jr2-git-0123abcd", "jr2-git-ssh"],
  });
  const want = JSON.parse(
    await readFile(new URL("../../../operator/testdata/repo-cache.objects.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.deepEqual(JSON.parse(JSON.stringify(got)), want);
});

test("the cache's config names each entry's Secrets and holds no value; probe's argv and lines", async () => {
  // The cache's LoadConfig reads the same file (operator/internal/instancecache), so the two cannot drift apart.
  const cm = repoCacheConfigMap({
    namespace: "jr2-demo",
    labels: {},
    credentials: [
      { match: "github.com/acme/", tokenSecret: "jr2-git-01234567" },
      { match: "*", sshSecret: "jr2-git-ssh" },
    ],
    clusterCidrs: ["10.244.0.0/16", "10.96.0.0/16"],
    capabilityKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
  }) as { data: Record<string, string> };
  const want = JSON.parse(
    await readFile(new URL("../../../operator/testdata/repo-cache.config.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.deepEqual(JSON.parse(cm.data["config.json"]!), want);
  assert.deepEqual(repoCacheProbeArgv(["https://github.com/acme/app.git"]), [
    "/manager",
    "instance-cache",
    "probe",
    "https://github.com/acme/app.git",
  ]);
  assert.deepEqual(
    probeLines(
      '{"url":"https://a/b.git","identity":"a/b","ok":true}\nnoise\n{"url":"x","ok":false,"error":"no\\u001bway"}\n',
    ),
    [
      { url: "https://a/b.git", identity: "a/b", ok: true },
      { url: "x", ok: false, error: "no�way" },
    ],
  );
});

test("the capability key: a PKCS #8 Ed25519 key in the operator's namespace, and its public half as the cache reads it (ADR-0051)", () => {
  const { manifest, publicKey } = newCapabilityKey("jr2-system");
  const m = manifest as { metadata: { name: string; namespace: string }; stringData: Record<string, string> };
  assert.equal(m.metadata.name, CAPABILITY_KEY_SECRET);
  assert.equal(m.metadata.namespace, "jr2-system");
  assert.equal(Buffer.from(publicKey, "base64").length, 32);
  assert.equal(m.stringData.public, publicKey);
  // The private half signs what the public half (as the cache reads it) verifies.
  const priv = createPrivateKey(m.stringData["private.pem"]!);
  assert.equal(priv.asymmetricKeyType, "ed25519");
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey, "base64")]);
  const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
  const msg = Buffer.from("jr2-cache-capability-v1\n{}");
  assert.ok(verify(null, msg, pub, sign(null, msg, priv)));
  // The API gives the data in base64: the public key, else the half of the private one; else nothing.
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  assert.equal(capabilityKeyPublic({ public: b64(publicKey) }), publicKey);
  assert.equal(capabilityKeyPublic({ "private.pem": b64(m.stringData["private.pem"]!) }), publicKey);
  assert.equal(capabilityKeyPublic({ public: b64("short") }), undefined);
  assert.equal(capabilityKeyPublic({}), undefined);
  assert.equal(capabilityKeyPublic(undefined), undefined);
  assert.notEqual(newCapabilityKey("jr2-system").publicKey, publicKey, "each key is new");
});
