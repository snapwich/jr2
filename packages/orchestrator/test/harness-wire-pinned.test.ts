// Each call of the Harness's wire goes on the mutual TLS of ADR-0058 when the Orchestrator has a
// pinned config for the placement: the echo, the live set, an exec of a `command` Effect, the sync
// and both legs of a Handoff ("The Harness's wire carries admit, each long-poll, abort, echo,
// attach and each leg of a Handoff"; "The echo uses the same wire"). The Harness here serves only
// behind that TLS, as the Custodian composition does on 8443, so a call on the old path (plain
// HTTP with a bearer) gets no answer. Each request must carry no bearer: the key is the
// credential. Socket-free (ADR-0010). The admission and the stream are in
// `harness-client-pinned.test.ts`, and the attach in `sandbox-kube.test.ts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createEchoPush, createExecPort, createLiveSetPush } from "../src/harness-client.ts";
import { harnessTransport } from "../src/harness-transport.ts";
import { handoffCarrier } from "../src/handoff-carry.ts";
import type { HandoffSource } from "../src/handoff.ts";
import { makeKeyCert } from "../src/key-cert.ts";
import { placementKey } from "../src/placement-key.ts";
import { createSyncPort } from "../src/sync-client.ts";
import { HANDOFF_CONTENT_TYPE } from "../src/wire.ts";
import { json, pinnedHarness } from "./_pinned-harness.ts";

const SIGNING = Buffer.alloc(32, 7);
const ENDPOINT = "http://ws-1.ns.svc:8080";

/** A Harness of placement `ws-1` behind the mutual TLS, and the pinned config that reaches it. */
function rig(answer: Parameters<typeof pinnedHarness>[2], placement = "ws-1") {
  const own = makeKeyCert();
  const harness = pinnedHarness(own, placementKey(SIGNING, placement).publicKey, answer);
  const pinned = { own: placementKey(SIGNING, placement), harnessKey: own.publicKey, connect: harness.connect };
  return { harness, pinned };
}

const noBearer = (requests: Array<{ authorization?: string }>) =>
  assert.ok(
    requests.every((r) => r.authorization === undefined),
    "the key is the credential: no bearer",
  );

test("the transport: a pinned config takes the TLS port and sends no bearer, even when a bearer is given", () => {
  const { pinned } = rig(() => {});
  const wire = harnessTransport(ENDPOINT, { pinned, token: "old-bearer" }, () => {
    throw new Error("not the old path");
  });
  assert.equal(wire.baseUrl, "https://ws-1.ns.svc:8443/");
  assert.deepEqual(wire.auth, {});
  const old = harnessTransport(ENDPOINT, { token: "old-bearer" }, fetch);
  assert.equal(old.baseUrl, ENDPOINT);
  assert.deepEqual(old.auth, { authorization: "Bearer old-bearer" });
});

test("the echo reaches a Harness in a Custodian on its mutual TLS, with no bearer", async () => {
  const { harness, pinned } = rig((_req, res) => json(res, 200, { printed: 1 }));
  await createEchoPush({ baseUrl: ENDPOINT, pinned })([{ kind: "status", status: "active", value: "s" }]);
  assert.deepEqual(
    harness.requests.map((r) => `${r.method} ${r.url}`),
    ["POST /echo"],
  );
  noBearer(harness.requests);
});

test("the live set reaches the Instance Harness on its mutual TLS, with no bearer", async () => {
  const { harness, pinned } = rig((_req, res) => json(res, 200, { freed: 2 }), "instance");
  const out = await createLiveSetPush({ baseUrl: "http://jr2-instance-harness.ns.svc:8080", pinned })([]);
  assert.deepEqual(out, { freed: 2 });
  assert.deepEqual(
    harness.requests.map((r) => `${r.method} ${r.url}`),
    ["PUT /agents"],
  );
  noBearer(harness.requests);
});

test("a command Effect's exec reaches its Harness on its mutual TLS, with no bearer", async () => {
  const { harness, pinned } = rig((req, res) => {
    if (req.method === "GET") return json(res, 200, { output: "", offset: 0 });
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    json(res, 200, {});
  });
  const port = createExecPort({ baseUrl: ENDPOINT, pinned });
  const signal = new AbortController().signal;
  await port.start("e1", { argv: ["true"], timeoutMs: 1_000, tail: 100 }, signal);
  await port.read("e1", undefined, signal);
  await port.kill("e1");
  await port.forget("e1");
  assert.deepEqual(
    harness.requests.map((r) => `${r.method} ${r.url}`),
    ["POST /exec/e1", "GET /exec/e1?live=long-poll", "POST /exec/e1/kill", "DELETE /exec/e1"],
  );
  noBearer(harness.requests);
});

test("the sync reaches its Harness on its mutual TLS, with no bearer", async () => {
  const { harness, pinned } = rig((_req, res) => json(res, 200, { sync: "already" }));
  const out = await createSyncPort({ baseUrl: ENDPOINT, pinned }).sync(
    { branch: "b", to: "a".repeat(40) } as never,
    new AbortController().signal,
  );
  assert.deepEqual(out, { sync: "already" });
  assert.deepEqual(
    harness.requests.map((r) => `${r.method} ${r.url}`),
    ["POST /sync"],
  );
  noBearer(harness.requests);
});

test("each leg of a Handoff reaches its Harness on its own mutual TLS, with no bearer", async () => {
  const bundle = Buffer.from("BUNDLE");
  const frames = Buffer.concat([
    Buffer.from(`${JSON.stringify({ bundle: bundle.length })}\n${JSON.stringify({ data: bundle.length })}\n`),
    bundle,
    Buffer.from(`${JSON.stringify({ end: true })}\n`),
  ]);
  const parent = rig((_req, res) => {
    res.writeHead(200, { "content-type": HANDOFF_CONTENT_TYPE });
    res.end(frames);
  }, "ws-parent");
  const child = rig((_req, res) => json(res, 200, { landed: true }), "ws-child");
  const source: HandoffSource = {
    run: "run-1",
    sandbox: "ws-parent",
    endpoint: "http://ws-parent.ns.svc:8080",
    row: "row-1",
    slot: "app",
    path: "/work/app/coder",
    head: "a".repeat(40),
    branch: "fix/one",
  };
  const out = await handoffCarrier()({
    effect: "eff-1",
    source,
    from: { endpoint: "http://ws-parent.ns.svc:8080", sandbox: "ws-parent" },
    target: { endpoint: "http://ws-child.ns.svc:8080", sandbox: "ws-child" },
    bearer: (sandbox) => `old-bearer-${sandbox}`,
    pinned: (sandbox) => (sandbox === "ws-parent" ? parent.pinned : sandbox === "ws-child" ? child.pinned : undefined),
    signal: new AbortController().signal,
  });
  assert.deepEqual(out, { outcome: "carried" });
  assert.deepEqual(
    parent.harness.requests.map((r) => `${r.method} ${r.url}`),
    ["POST /handoff"],
  );
  assert.deepEqual(
    child.harness.requests.map((r) => `${r.method} ${r.url}`),
    ["PUT /handoffs/eff-1"],
  );
  assert.ok(child.harness.requests[0]!.body.equals(frames), "the child got each frame");
  noBearer([...parent.harness.requests, ...child.harness.requests]);
});

test("a Handoff leg whose Harness proves another key is not carried, and no request reaches it", async () => {
  const parent = rig((_req, res) => json(res, 500, {}), "ws-parent");
  const out = await handoffCarrier({ retryWaitsMs: [] })({
    effect: "eff-1",
    source: { sandbox: "ws-parent", path: "/w", head: "a".repeat(40) } as HandoffSource,
    from: { endpoint: "http://ws-parent.ns.svc:8080", sandbox: "ws-parent" },
    target: { endpoint: "http://ws-child.ns.svc:8080", sandbox: "ws-child" },
    bearer: () => undefined,
    pinned: () => ({ ...parent.pinned, harnessKey: makeKeyCert().publicKey }),
    signal: new AbortController().signal,
  });
  assert.equal(out.outcome, "unknown");
  assert.equal(parent.harness.requests.length, 0);
  assert.equal(parent.harness.connections(), 1, "a refused key is not sent again");
});
