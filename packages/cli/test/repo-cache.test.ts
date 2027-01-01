// The Instance's Repo cache (ADR-0051, ADR-0084): what `jr2 up` applies is the operator's
// `instancecache.Objects` for the same Shape, which `packages/operator/testdata/repo-cache.objects.json` holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  capabilityKeyConfigMap,
  capabilityKeyPublic,
  CAPABILITY_KEY_CONFIGMAP,
  CAPABILITY_KEY_SECRET,
  ensureCapabilityKey,
  newCapabilityKey,
  readCapabilityKey,
  probeLines,
  repoCacheConfigMap,
  repoCacheCredentialsOf,
  repoCacheObjects,
  repoCacheProbeArgv,
} from "../src/converge/repo-cache.ts";

test("the cache's objects for the golden Shape are packages/operator/testdata/repo-cache.objects.json", async () => {
  // The Shape of goldenShape() in packages/operator/internal/instancecache/objects_golden_test.go.
  const got = repoCacheObjects({
    namespace: "jr2-demo",
    image:
      "ghcr.io/snapwich/jr2-repo-cache:0.10.0@sha256:9999999999999999999999999999999999999999999999999999999999999999",
    labels: { "app.kubernetes.io/part-of": "jr2", "jr2.dev/instance": "demo" },
    storage: "20Gi",
    credentials: [
      { folder: "jr2-git-0123abcd", secret: "jr2-git-0123abcd", files: [{ key: "password", path: "password" }] },
      { folder: "jr2-git-4567cdef", secret: "github", files: [{ key: "token", path: "password" }] },
      {
        folder: "jr2-git-ssh",
        secret: "jr2-git-ssh",
        files: [
          { key: "identity", path: "identity" },
          { key: "known_hosts", path: "known_hosts" },
        ],
      },
    ],
  });
  const want = JSON.parse(
    await readFile(new URL("../../operator/testdata/repo-cache.objects.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.deepEqual(JSON.parse(JSON.stringify(got)), want);
});

test("the cache's config names each entry's folders and holds no value; probe's argv and lines", async () => {
  // The cache's LoadConfig reads the same file (packages/operator/internal/instancecache), so the two cannot
  // drift apart.
  const cm = repoCacheConfigMap({
    namespace: "jr2-demo",
    labels: {},
    credentials: [
      { match: "github.com/acme/", tokenFolder: "jr2-git-01234567" },
      { match: "*", sshFolder: "jr2-git-ssh" },
    ],
    clusterCidrs: ["10.244.0.0/16", "10.96.0.0/16"],
    capabilityKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
  }) as { data: Record<string, string> };
  const want = JSON.parse(
    await readFile(new URL("../../operator/testdata/repo-cache.config.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.deepEqual(JSON.parse(cm.data["config.json"]!), want);
  assert.deepEqual(repoCacheProbeArgv(["https://github.com/acme/app.git"]), [
    "/manager",
    "instance-cache",
    "probe",
    "--",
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

test("the cache mounts each clone credential by reference: one key as the token's file, and the two files of an ssh key (ADR-0051)", () => {
  const sshKey = { secretRef: { name: "deploy" } };
  const literal = {
    match: "a.test/",
    token: "A",
    folder: "jr2-git-a",
    secret: "jr2-git-a",
    key: "password",
    value: "v",
  };
  const own = { match: "b.test/", token: "B", folder: "jr2-git-b", secret: "github", key: "token" };
  const { credentials, folders } = repoCacheCredentialsOf(
    [{ match: "a.test/", token: "A", sshKey }, { match: "b.test/", token: "B", sshKey }, { match: "*" }],
    [literal, own],
  );
  assert.deepEqual(credentials, [
    { match: "a.test/", tokenFolder: "jr2-git-a", sshFolder: "deploy" },
    { match: "b.test/", tokenFolder: "jr2-git-b", sshFolder: "deploy" },
    { match: "*" },
  ]);
  assert.deepEqual(
    folders.map((f) => [f.folder, f.secret, f.files.map((i) => `${i.key} as ${i.path}`)]),
    [
      ["jr2-git-a", "jr2-git-a", ["password as password"]],
      ["deploy", "deploy", ["identity as identity", "known_hosts as known_hosts"]],
      ["jr2-git-b", "github", ["token as password"]],
    ],
    "two entries with one key have one folder",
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
  // The API gives the data in base64: the half of the private key alone, which the operator signs with.
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  assert.equal(capabilityKeyPublic({ "private.pem": b64(m.stringData["private.pem"]!) }), publicKey);
  // A `public` alone is no key: the operator cannot sign with it.
  assert.equal(capabilityKeyPublic({ public: b64(publicKey) }), undefined);
  assert.equal(capabilityKeyPublic({ public: b64("short") }), undefined);
  // A `private.pem` that holds the PEM of a public key is no key either: the operator cannot sign with it.
  const publicPem = createPublicKey(m.stringData["private.pem"]!).export({ format: "pem", type: "spki" }).toString();
  assert.equal(capabilityKeyPublic({ "private.pem": b64(publicPem), public: b64(publicKey) }), undefined);
  // A private key that is not Ed25519 is no key.
  const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ format: "pem", type: "pkcs8" });
  assert.equal(capabilityKeyPublic({ "private.pem": b64(rsa.toString()) }), undefined);
  assert.equal(capabilityKeyPublic({}), undefined);
  assert.equal(capabilityKeyPublic(undefined), undefined);
  assert.notEqual(newCapabilityKey("jr2-system").publicKey, publicKey, "each key is new");
});

/** A cluster that records each read and each write, with the objects of `have` by `<namespace>/<kind>/<name>`. */
function fakeKube(have: Record<string, unknown> = {}, forbidden?: string) {
  const reads: string[] = [];
  const applied: Array<Record<string, any>> = [];
  const objects = new Map(Object.entries(have));
  return {
    reads,
    applied,
    async getJson<T>(opts: { kind: string; name: string; namespace?: string }): Promise<T | undefined> {
      const key = `${opts.namespace ?? ""}/${opts.kind.toLowerCase()}/${opts.name}`;
      reads.push(key);
      if (forbidden !== undefined) return undefined; // getJson reads each failure as absent
      return objects.get(key) as T | undefined;
    },
    async listJson<T>(opts: { kind: string; fieldSelector?: string; namespace?: string }): Promise<T[]> {
      const key = `${opts.namespace ?? ""}/${opts.kind.toLowerCase()}/${opts.fieldSelector?.replace(/^metadata\.name=/, "")}`;
      reads.push(key);
      if (forbidden !== undefined) throw new Error(forbidden);
      const one = objects.get(key);
      return (one !== undefined ? [one] : []) as T[];
    },
    async create(opts: { manifest: string }): Promise<"created" | "exists"> {
      const obj = JSON.parse(opts.manifest);
      const key = `${obj.metadata.namespace}/${String(obj.kind).toLowerCase()}/${obj.metadata.name}`;
      if (objects.has(key)) return "exists";
      const data = Object.fromEntries(
        Object.entries(obj.stringData as Record<string, string>).map(([k, v]) => [
          k,
          Buffer.from(v).toString("base64"),
        ]),
      );
      objects.set(key, { ...obj, stringData: undefined, data });
      return "created";
    },
    async apply(opts: { manifest: string }): Promise<void> {
      applied.push(JSON.parse(opts.manifest));
    },
  };
}

test("the ConfigMap of the capability key holds its public half alone, and each converge that manages the key applies it from the Secret (ADR-0051)", async () => {
  const pub = Buffer.alloc(32, 7).toString("base64");
  assert.deepEqual(capabilityKeyConfigMap("jr2-system", pub), {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: CAPABILITY_KEY_CONFIGMAP,
      namespace: "jr2-system",
      labels: { "app.kubernetes.io/part-of": "jr2" },
    },
    data: { public: pub },
  });
  assert.equal(CAPABILITY_KEY_CONFIGMAP, "jr2-capability-key");

  // A key that this converge makes: its public half goes into the ConfigMap.
  const made = fakeKube();
  const madeKey = await ensureCapabilityKey(made, { namespace: "jr2-system" });
  assert.deepEqual(made.applied, [capabilityKeyConfigMap("jr2-system", madeKey)]);

  // A key that exists: the ConfigMap agrees with the Secret that the operator mounts, at each converge.
  const { manifest, publicKey } = newCapabilityKey("jr2-system");
  const stringData = (manifest as { stringData: Record<string, string> }).stringData;
  const secret = {
    data: Object.fromEntries(Object.entries(stringData).map(([k, v]) => [k, Buffer.from(v).toString("base64")])),
  };
  const kept = fakeKube({ "jr2-system/secret/jr2-capability-key": secret });
  assert.equal(await ensureCapabilityKey(kept, { namespace: "jr2-system" }), publicKey);
  assert.deepEqual(kept.applied, [capabilityKeyConfigMap("jr2-system", publicKey)]);
});

test("the public half of a Secret is the half of the private.pem that the operator signs with, also when its public names another key (ADR-0051)", async () => {
  const a = newCapabilityKey("jr2-system");
  const b = newCapabilityKey("jr2-system");
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  const pemOf = (k: typeof a) => (k.manifest as { stringData: Record<string, string> }).stringData["private.pem"]!;
  const data = { "private.pem": b64(pemOf(a)), public: b64(b.publicKey) };
  assert.equal(capabilityKeyPublic(data), a.publicKey);
  // A private.pem that holds no Ed25519 key cannot sign, so a public beside it gives no key.
  assert.equal(capabilityKeyPublic({ "private.pem": b64("not a pem"), public: b64(b.publicKey) }), undefined);

  // The PEM of another key's public half after the private key does not change the half: the public half is that of
  // the private key that the operator reads, the first PEM block. When the first block is not a private key, the
  // operator cannot sign, so there is no key.
  const publicPemOf = (k: typeof a) => createPublicKey(pemOf(k)).export({ format: "pem", type: "spki" }).toString();
  assert.equal(capabilityKeyPublic({ "private.pem": b64(pemOf(a) + publicPemOf(b)) }), a.publicKey);
  assert.equal(capabilityKeyPublic({ "private.pem": b64(publicPemOf(b) + pemOf(a)) }), undefined);

  const mixed = fakeKube({ "jr2-system/secret/jr2-capability-key": { data } });
  assert.equal(await ensureCapabilityKey(mixed, { namespace: "jr2-system" }), a.publicKey);
  assert.deepEqual(mixed.applied, [capabilityKeyConfigMap("jr2-system", a.publicKey)]);
});

test("a Secret of the capability key with no valid private.pem is a refusal that names private.pem, also when its public is a key (ADR-0051)", async () => {
  const b = newCapabilityKey("jr2-system");
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  for (const data of [{ public: b64(b.publicKey) }, { "private.pem": b64("not a pem"), public: b64(b.publicKey) }]) {
    const kube = fakeKube({ "jr2-system/secret/jr2-capability-key": { data } });
    await assert.rejects(ensureCapabilityKey(kube, { namespace: "jr2-system" }), (err: Error) => {
      assert.match(err.message, /jr2-capability-key of jr2-system holds no valid `private\.pem`/);
      assert.match(err.message, /PKCS #8 PEM of an Ed25519 key/);
      return true;
    });
    assert.deepEqual(kube.applied, [], "no ConfigMap is applied");
  }
});

test("with operator.manage: false the public half is read from the ConfigMap alone, by the strict check, and never from a Secret (ADR-0051)", async () => {
  const pub = Buffer.alloc(32, 7).toString("base64");
  const at = "jr2-system/configmap/jr2-capability-key";
  const read = async (have: Record<string, unknown>) => {
    const kube = fakeKube(have);
    const got = await readCapabilityKey(kube, { namespace: "jr2-system" });
    assert.deepEqual(kube.reads, [at], "one read: the ConfigMap");
    return got;
  };
  assert.equal(await read({ [at]: { data: { public: pub } } }), pub);
  assert.equal(await read({ [at]: { data: { public: `${pub}\n` } } }), pub);
  // A Secret that holds the key is not read: the user of `jr2 up` needs no right on the Secrets of jr2-system.
  const secret = { data: { public: Buffer.from(pub).toString("base64") } };
  assert.equal(await read({ "jr2-system/secret/jr2-capability-key": secret }), undefined);
  assert.equal(await read({}), undefined);
  for (const bad of [
    "short",
    Buffer.alloc(31, 7).toString("base64"),
    Buffer.alloc(33, 7).toString("base64"),
    Buffer.from(pub).toString("base64"),
    pub.replace("=", ""),
    `${pub.slice(0, 10)}-${pub.slice(11)}`,
  ]) {
    assert.equal(await read({ [at]: { data: { public: bad } } }), undefined, bad);
  }
  assert.equal(await read({ [at]: { data: {} } }), undefined);
  assert.equal(await read({ [at]: {} }), undefined);
});

test("with operator.manage: false a read of the ConfigMap that the cluster refuses is a refusal that says so, and names the right that the admin grants (ADR-0051)", async () => {
  const kube = fakeKube({}, 'Error from server (Forbidden): configmaps is forbidden: User "dev" cannot list resource');
  await assert.rejects(readCapabilityKey(kube, { namespace: "jr2-system" }), (err: Error) => {
    assert.match(err.message, /jr2 cannot read the ConfigMap jr2-capability-key of jr2-system/);
    assert.match(err.message, /Forbidden/);
    assert.match(err.message, /`list` on ConfigMaps in jr2-system/);
    assert.doesNotMatch(err.message, /absent/);
    return true;
  });
});
