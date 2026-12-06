// The Instance Effector over mutual TLS (ADR-0068, ADR-0058): the Orchestrator proves the Instance's
// placement key, `placementKey(signingKey, "instance")`, and accepts only the Effector's key that
// `jr2 up` gives. Its replicas are the addresses of its headless Service, each on 8444. A request
// carries no signature and no bearer, and goes to no address that the Service does not give now.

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
} from "../src/effector-wire.ts";
import { makeKeyCert } from "../src/key-cert.ts";
import { placementKey } from "../src/placement-key.ts";
import { json, pinnedHarness, type PinnedRequest } from "./_pinned-harness.ts";

const SIGNING = Buffer.alloc(32, 9);
const SERVICE = "jr2-instance-effector.ns.svc:8444";
const REPLICAS = ["10.1.0.4", "10.1.0.5"];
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
    const r = { name: "effector-0", address: `${REPLICAS[0]}:${EFFECTOR_TLS_PORT}` };
    return json(res, q.method === "POST" ? 202 : 200, { effect: id, replica: r, state: "running" });
  });
}

function rig(effectorKey: string, connect: () => import("node:stream").Duplex) {
  const dials: Array<{ host: string; port: number }> = [];
  const looked: string[] = [];
  const transport = instanceEffectorTransport({
    own: placementKey(SIGNING, "instance"),
    effectorKey,
    service: SERVICE,
    lookup: async (host) => {
      looked.push(host);
      return [...REPLICAS, "fd00::1"];
    },
    connect: (host, port) => {
      dials.push({ host, port });
      return connect();
    },
  });
  return { transport, dials, looked };
}

test("the Instance Effector's replicas are its Service's IPv4 addresses on 8444, each dialed with the mutual TLS", async () => {
  const own = makeKeyCert();
  const effector = replica(own);
  const r = rig(own.publicKey, effector.connect);
  assert.equal(r.transport.proven, true);
  assert.deepEqual(await r.transport.replicas(), ["10.1.0.4:8444", "10.1.0.5:8444"]);
  assert.deepEqual(r.looked, ["jr2-instance-effector.ns.svc"]);
  const client = createEffectorClient({ transport: r.transport });
  const started = await client.start("e1", req, signal);
  assert.equal(started.state, "running");
  assert.equal(r.dials.length, 1);
  assert.ok(REPLICAS.includes(r.dials[0]!.host));
  assert.equal(r.dials[0]!.port, EFFECTOR_TLS_PORT);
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

test("an answer's replica that is not an address of the Service now is not dialed", async () => {
  const own = makeKeyCert();
  const effector = replica(own);
  const r = rig(own.publicKey, effector.connect);
  const client = createEffectorClient({ transport: r.transport });
  await assert.rejects(client.poll({ name: "x", address: "192.0.2.7:8444" }, "e1", signal), /not a replica/);
  assert.equal(r.dials.length, 0, "no connection to an address that a peer chose");
});

test("a replica that proves another key than the one `jr2 up` gave is not the Effector: forged, and it reads no request", async () => {
  const effector = replica(makeKeyCert());
  const r = rig(makeKeyCert().publicKey, effector.connect);
  await assert.rejects(createEffectorClient({ transport: r.transport }).start("e1", req, signal), EffectorForged);
  assert.equal(effector.requests.length, 0);
});

test("a replica that pins another placement's key refuses the Orchestrator: forged, and it reads no request", async () => {
  const own = makeKeyCert();
  const effector = replica(own, placementKey(SIGNING, "ws-1").publicKey);
  const r = rig(own.publicKey, effector.connect);
  await assert.rejects(createEffectorClient({ transport: r.transport }).start("e1", req, signal), EffectorForged);
  assert.equal(effector.requests.length, 0);
});
