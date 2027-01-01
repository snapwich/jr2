// Each call of the Harness's wire goes on the mutual TLS of ADR-0058 when the Orchestrator has a
// pinned config for the placement: the echo, the live set, an exec of a `command` Effect, the sync
// and both legs of a Handoff ("The Harness's wire carries admit, each long-poll, abort, echo,
// attach and each leg of a Handoff"; "The echo uses the same wire"). The Harness here serves only
// behind that TLS, as the Custodian composition does on 8443, so a call on plain HTTP gets no
// answer. Each request must carry no bearer: the key is the credential. Socket-free (ADR-0010). The admission and the stream are in
// `harness-client-pinned.test.ts`, and the attach in `workspace-kube.test.ts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createEchoPush, createExecPort, createLiveSetPush } from "../../src/turns/harness-client.ts";
import { harnessTransport } from "../../src/turns/harness-transport.ts";
import { handoffCarrier } from "../../src/effects/handoff-carry.ts";
import type { HandoffSource } from "../../src/effects/handoff.ts";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { createSyncPort } from "../../src/effects/sync-client.ts";
import { HEAD_AND_BYTES, headAndBytes } from "@jr2/agent-protocol/head-and-bytes";
import { HANDOFF_CONTENT_TYPE, type ExecCall } from "@jr2/agent-protocol/wire";
import { json, pinnedHarness } from "../_pinned-harness.ts";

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

test("the transport: a pinned config takes the TLS port; with none, the plain path", () => {
  const { pinned } = rig(() => {});
  const wire = harnessTransport(ENDPOINT, { pinned }, () => {
    throw new Error("not the plain path");
  });
  assert.equal(wire.baseUrl, "https://ws-1.ns.svc:8443/");
  const plain = harnessTransport(ENDPOINT, {}, fetch);
  assert.equal(plain.baseUrl, ENDPOINT);
  assert.equal(plain.fetch, fetch);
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
    if (req.method === "GET") return json(res, 200, { state: "running", stream: "", next: 0 });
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
  await port.read("e1", undefined, 100, signal);
  await port.kill("e1");
  await port.forget("e1");
  assert.deepEqual(
    harness.requests.map((r) => `${r.method} ${r.url}`),
    ["POST /exec/e1", "GET /exec/e1?live=long-poll", "POST /exec/e1/kill", "DELETE /exec/e1"],
  );
  noBearer(harness.requests);
});

test("the program of a command reaches its Harness on its mutual TLS: the head and the bytes of its stdin, as they are", async () => {
  const state = { state: "exited", code: 0, stdout: 2, stderr: 1 };
  const { harness, pinned } = rig((req, res) => {
    if (req.method === "POST") return json(res, 201, { id: "e1", call: 1 });
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url?.includes("/stream")) return json(res, 200, { stream: "", next: 0, ended: true });
    res.writeHead(200, { "content-type": HEAD_AND_BYTES });
    res.end(headAndBytes(state, [Uint8Array.of(0xff, 0x00, 0x0a)]));
  });
  const port = createExecPort({ baseUrl: ENDPOINT, pinned });
  const signal = new AbortController().signal;
  const call: ExecCall = { call: "program", argv: ["cat"], stdin: true, timeoutMs: 1_000, maxOutput: 100 };
  // Bytes that are no UTF-8, so a body that went through a string would differ.
  const stdin = Uint8Array.of(0x00, 0xff, 0xfe, 0x80);
  await port.startCall("e1", 1, call, stdin, signal);
  assert.equal((await port.streamCall("e1", 1, 0, signal))?.ended, true);
  const answer = await port.readCall("e1", 1, 200, signal);
  assert.deepEqual(answer?.head, state);
  assert.deepEqual([...answer!.bytes], [0xff, 0x00, 0x0a]);
  await port.endCalls("e1");
  assert.deepEqual(
    harness.requests.map((r) => `${r.method} ${r.url}`),
    [
      "POST /exec/e1/calls/1",
      "GET /exec/e1/calls/1/stream?offset=0&live=long-poll",
      "GET /exec/e1/calls/1?live=long-poll",
      "DELETE /exec/e1/calls",
    ],
  );
  assert.deepEqual(harness.requests[0]!.body, Buffer.from(headAndBytes(call, [stdin])));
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
    pinned: () => ({ ...parent.pinned, harnessKey: makeKeyCert().publicKey }),
    signal: new AbortController().signal,
  });
  assert.equal(out.outcome, "unknown");
  assert.equal(parent.harness.requests.length, 0);
  assert.equal(parent.harness.connections(), 1, "a refused key is not sent again");
});
