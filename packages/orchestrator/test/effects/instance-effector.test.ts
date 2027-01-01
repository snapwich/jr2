// The Instance Effector over mutual TLS (ADR-0068, ADR-0058): the Orchestrator proves the Instance's
// placement key, `placementKey(signingKey, "instance")`, and accepts only the Effector's key that
// `jr2 up` gives. It is the `effector` container of the Instance Custodian, one pod of one replica,
// so it has one address: the Custodian's Service on 8444. A request carries no signature and no
// bearer, and goes to no other address.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import {
  createEffectorClient,
  createMacClient,
  EFFECTOR_TLS_PORT,
  EffectorForged,
  instanceEffectorTransport,
  MAC_PATH,
  type StartRequest,
} from "../../src/effects/effector-wire.ts";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { json, pinnedHarness, refusedByEffector, type PinnedRequest } from "../_pinned-harness.ts";

const SIGNING = Buffer.alloc(32, 9);
const ADDRESS = "jr2-custodian-instance.ns.svc:8444";
const signal = new AbortController().signal;
const req: StartRequest = {
  kind: "http",
  method: "GET",
  url: [{ text: "https://api.example.com" }],
  timeoutMs: 1000,
  maxBody: 4096,
};

/** One Instance Effector replica: it pins the Instance's placement key and answers each request. */
function replica(own = makeKeyCert(), pins = placementKey(SIGNING, "instance").publicKey) {
  return pinnedHarness(own, pins, (q: PinnedRequest, res: ServerResponse) => {
    if (q.url === MAC_PATH) return json(res, 200, { match: true });
    const id = decodeURIComponent(q.url.replace(/^\/effects\//, ""));
    const r = { name: "effector-0", address: ADDRESS };
    return json(res, q.method === "POST" ? 202 : 200, { effect: id, replica: r, state: "running" });
  });
}

function rig(effectorKey: string, connect: () => import("node:stream").Duplex) {
  const dials: Array<{ host: string; port: number }> = [];
  const transport = instanceEffectorTransport({
    own: placementKey(SIGNING, "instance"),
    effectorKey,
    address: ADDRESS,
    connect: (host, port) => {
      dials.push({ host, port });
      return connect();
    },
  });
  return { transport, dials };
}

test("the Instance Effector is one address, the Instance Custodian's Service on 8444, dialed with the mutual TLS", async () => {
  const own = makeKeyCert();
  const effector = replica(own);
  const r = rig(own.publicKey, effector.connect);
  assert.equal(r.transport.proven, true);
  assert.deepEqual(await r.transport.replicas(), [ADDRESS]);
  const client = createEffectorClient({ transport: r.transport });
  const started = await client.start("e1", req, signal);
  assert.equal(started.state, "running");
  assert.deepEqual(r.dials, [{ host: "jr2-custodian-instance.ns.svc", port: EFFECTOR_TLS_PORT }]);
  const [sent] = effector.requests;
  assert.equal(sent!.url, "/effects/e1");
  assert.equal(sent!.authorization, undefined, "no bearer: the key is the credential");
  assert.deepEqual(JSON.parse(sent!.body.toString()), req);
  // The mac check of a Hook goes on the same wire (ADR-0068, ADR-0078).
  const mac = createMacClient({ transport: r.transport });
  assert.equal(
    await mac({ secret: "S", alg: "sha256", bytes: new Uint8Array([1]), signature: new Uint8Array([2]) }),
    true,
  );
});

test("an answer's replica that is not the Instance Effector's address is not dialed", async () => {
  const own = makeKeyCert();
  const effector = replica(own);
  const r = rig(own.publicKey, effector.connect);
  const client = createEffectorClient({ transport: r.transport });
  await assert.rejects(
    client.poll({ name: "x", address: "192.0.2.7:8444" }, "e1", signal),
    /not the Instance Effector's address/,
  );
  assert.equal(r.dials.length, 0, "no connection to an address that a peer chose");
});

test("a replica that proves another key than the one `jr2 up` gave is not the Effector: forged, and it reads no request", async () => {
  const effector = replica(makeKeyCert());
  const r = rig(makeKeyCert().publicKey, effector.connect);
  await assert.rejects(createEffectorClient({ transport: r.transport }).start("e1", req, signal), EffectorForged);
  assert.equal(effector.requests.length, 0);
});

test("a replica that refuses the Orchestrator's key: forged", async () => {
  const transport = instanceEffectorTransport({
    own: placementKey(SIGNING, "ws-1"),
    effectorKey: makeKeyCert().publicKey,
    address: ADDRESS,
    fetch: refusedByEffector,
  });
  await assert.rejects(createEffectorClient({ transport }).start("e1", req, signal), EffectorForged);
});

// The Effector gives no session ticket (ADR-0058), so a connection that ends with no alert says nothing
// of the key: the Effector can have read the start and died. Then the Effect asks again, and is not settled.
test("a replica that ends the connection with no alert is lost, and not forged", async () => {
  const own = makeKeyCert();
  // Node ends the connection of another key with no alert: here it is an Effector that died.
  const effector = replica(own, placementKey(SIGNING, "ws-1").publicKey);
  const r = rig(own.publicKey, effector.connect);
  await assert.rejects(
    createEffectorClient({ transport: r.transport }).start("e1", req, signal),
    (err) => !(err instanceof EffectorForged),
  );
  assert.equal(effector.requests.length, 0);
});

test("a key that is not a raw Ed25519 public key, or an address with no port, is refused before any dial", () => {
  const own = placementKey(SIGNING, "instance");
  for (const effectorKey of ["", "short", Buffer.alloc(31, 1).toString("base64")]) {
    assert.throws(() => instanceEffectorTransport({ own, effectorKey, address: ADDRESS }), /JR2_INSTANCE_EFFECTOR_KEY/);
  }
  for (const address of ["jr2-custodian-instance", ":8444", "host:port"]) {
    assert.throws(
      () => instanceEffectorTransport({ own, effectorKey: makeKeyCert().publicKey, address }),
      /not host:port/,
    );
  }
});
