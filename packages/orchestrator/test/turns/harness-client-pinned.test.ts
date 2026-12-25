// The Orchestrator dials a Harness in a Custodian with mutual TLS (ADR-0058): the placement's key as
// its client certificate, the Harness's key alone accepted, no bearer. A refused key is a
// `SettlementFault` at once, never a retry or a parked Turn ("A refused key is a fault, not a
// reconnect"). Socket-free (ADR-0010): the fake Harness is a TLS server that the test hands linked
// pairs of streams.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { createHarnessClient, harnessTlsUrl, SettlementFault } from "../../src/turns/harness-client.ts";
import { makeKeyCert, type KeyCert } from "@jr2/agent-protocol/key-cert";
import { peerProved, pinnedServerOptions } from "@jr2/agent-protocol/pinned-tls";
import { placementKey } from "../../src/cluster/placement-key.ts";
import type { AgentDefinition } from "../../src/turns/agent.ts";
import { linkedPair } from "../_tls-pair.ts";

const SIGNING = Buffer.alloc(32, 3);
const DEFINITION = { model: "faux/model", instructions: "code" } as AgentDefinition;

/** A Harness of `placement` that pins `pins` (the Orchestrator's key it was given). */
function fakeHarness(own: KeyCert, pins: string) {
  const requests: Array<{ method: string; url: string; authorization?: string }> = [];
  let connections = 0;
  const http = createHttpServer((req, res) => {
    requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
    });
    req.resume();
    if (req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamUrl: "/agents/coder/i1", offset: "0", submissionId: "s1" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "stream-next-offset": "1" });
    res.end(JSON.stringify([{ type: "submission-settled", submissionId: "s1", outcome: "completed" }]));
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

function client(harnessKey: string, connect: () => import("node:stream").Duplex) {
  return createHarnessClient({
    baseUrl: "http://ws-1.ns.svc:8080",
    pinned: { own: placementKey(SIGNING, "ws-1"), harnessKey, connect },
    backoffInitialMs: 1,
    backoffMaxMs: 2,
    admitWindowMs: 2_000,
    log: () => {},
  });
}

test("a Harness's address goes to its TLS port", () => {
  assert.equal(harnessTlsUrl("http://ws-1.ns.svc:8080"), "https://ws-1.ns.svc:8443/");
  assert.equal(harnessTlsUrl("https://h:9000/"), "https://h:9000/");
});

test("the placement's key admits and follows the stream, with no bearer", async () => {
  const harness = makeKeyCert();
  const fake = fakeHarness(harness, placementKey(SIGNING, "ws-1").publicKey);
  const c = client(harness.publicKey, fake.connect);
  const admission = await c.send("coder", "i1", { message: "go", definition: DEFINITION });
  assert.equal(admission.submissionId, "s1");
  assert.match(admission.streamUrl, /^https:\/\/ws-1\.ns\.svc:8443\/agents\/coder\/i1$/);
  await c.wait(admission);
  assert.equal(fake.requests.length, 2);
  assert.ok(
    fake.requests.every((r) => r.authorization === undefined),
    "the key is the credential: no bearer",
  );
});

test("a Harness that proves another key: the admission is a SettlementFault, sent once", async () => {
  const harness = makeKeyCert();
  const fake = fakeHarness(harness, placementKey(SIGNING, "ws-1").publicKey);
  const c = client(makeKeyCert().publicKey, fake.connect);
  await assert.rejects(c.send("coder", "i1", { message: "go", definition: DEFINITION }), (err: unknown) => {
    assert.ok(err instanceof SettlementFault, String(err));
    assert.match(err.message, /JR2_PEER_KEY|another key|pinned key/);
    return true;
  });
  assert.equal(fake.connections(), 1, "not sent again");
  assert.equal(fake.requests.length, 0);
});

test("a Harness that refuses the Orchestrator's key: the admission is a SettlementFault, sent once", async () => {
  const harness = makeKeyCert();
  // The Harness was given the key of another placement.
  const fake = fakeHarness(harness, placementKey(SIGNING, "ws-2").publicKey);
  const c = client(harness.publicKey, fake.connect);
  await assert.rejects(c.send("coder", "i1", { message: "go", definition: DEFINITION }), (err: unknown) => {
    assert.ok(err instanceof SettlementFault, String(err));
    assert.match(err.message, /refused on every retry/);
    return true;
  });
  assert.equal(fake.connections(), 1);
  assert.equal(fake.requests.length, 0);
});

test("wait: a refused key settles as a SettlementFault, and does not park the Turn", async () => {
  const harness = makeKeyCert();
  const fake = fakeHarness(harness, placementKey(SIGNING, "ws-2").publicKey);
  const c = client(harness.publicKey, fake.connect);
  const started = performance.now();
  await assert.rejects(
    c.wait({ streamUrl: "https://ws-1.ns.svc:8443/agents/coder/i1", offset: "0", submissionId: "s1" } as never),
    SettlementFault,
  );
  assert.equal(fake.connections(), 1, "one try");
  assert.ok(performance.now() - started < 5_000);
});

test("the seam's key is read for each connection: a key that the seam does not know refuses at once", async () => {
  const harness = makeKeyCert();
  const fake = fakeHarness(harness, placementKey(SIGNING, "ws-1").publicKey);
  const c = createHarnessClient({
    baseUrl: "http://ws-1.ns.svc:8080",
    pinned: { own: placementKey(SIGNING, "ws-1"), harnessKey: () => "", connect: fake.connect },
    admitWindowMs: 50,
    backoffInitialMs: 1,
    backoffMaxMs: 2,
    log: () => {},
  });
  await assert.rejects(c.send("coder", "i1", { message: "go", definition: DEFINITION }), SettlementFault);
  assert.equal(fake.connections(), 0, "no connection without a key to pin");
});

// The status of the Workspace object gives no key, or a value that is no key: the Orchestrator
// trusts no other key for the placement, so each retry is refused the same way. `wait` settles that
// as a SettlementFault and does not park the Turn (ADR-0058).
for (const [what, given] of [
  ["no key", () => ""],
  ["a value that is no key", () => "not-a-key"],
  ["a key of 31 bytes", () => Buffer.alloc(31, 1).toString("base64")],
] as const) {
  test(`the seam gives ${what}: send and wait each settle as a SettlementFault, with no connection`, async () => {
    const harness = makeKeyCert();
    const fake = fakeHarness(harness, placementKey(SIGNING, "ws-1").publicKey);
    let reads = 0;
    const c = createHarnessClient({
      baseUrl: "http://ws-1.ns.svc:8080",
      pinned: {
        own: placementKey(SIGNING, "ws-1"),
        harnessKey: () => {
          reads++;
          return given();
        },
        connect: fake.connect,
      },
      admitWindowMs: 2_000,
      backoffInitialMs: 1,
      backoffMaxMs: 2,
      log: () => {},
    });
    await assert.rejects(c.send("coder", "i1", { message: "go", definition: DEFINITION }), SettlementFault);
    assert.equal(reads, 1, "the admission is not sent again");
    reads = 0;
    const waiting = c.wait({
      streamUrl: "https://ws-1.ns.svc:8443/agents/coder/i1",
      offset: "0",
      submissionId: "s1",
    } as never);
    const parked = new Promise<"parked">((resolve) => setTimeout(() => resolve("parked"), 2_000).unref());
    const outcome = await Promise.race([
      waiting.then(
        () => "settled",
        (err: unknown) => err,
      ),
      parked,
    ]);
    assert.ok(outcome instanceof SettlementFault, `wait gave ${String(outcome)}`);
    assert.match(outcome.message, /ADR-0058/);
    assert.equal(reads, 1, "one read of the seam: no retry");
    assert.equal(fake.connections(), 0, "no connection without a key to pin");
  });
}
