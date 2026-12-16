import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeSpans, type Span } from "@jr2/orchestrator/internal";
import { readOtlp, startCollector, TRACES_PATH } from "./otlp-collector.ts";

/** A root in the OTLP JSON form that the Orchestrator's encoder writes: ids in hex, times as strings
 * of nanoseconds, an `intValue` as a string. */
const ROOT = {
  traceId: "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a",
  spanId: "1111111111111111",
  name: "run review",
  kind: 1,
  startTimeUnixNano: "1700000000000000000",
  endTimeUnixNano: "1700000000250000000",
  attributes: [
    { key: "jr2.run.id", value: { stringValue: "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a" } },
    { key: "jr2.usage.input_tokens", value: { intValue: "100" } },
    { key: "jr2.usage.cost_usd", value: { doubleValue: 0.00045 } },
    { key: "jr2.usage.complete", value: { boolValue: true } },
    { key: "error.type", value: { stringValue: "failed" } },
  ],
  events: [
    {
      timeUnixNano: "1700000000100000000",
      name: "state",
      attributes: [{ key: "jr2.state", value: { stringValue: "done" } }],
    },
  ],
  droppedEventsCount: 2,
  links: [{ traceId: "aa".repeat(16), spanId: "bb".repeat(8), attributes: [] }],
  status: { code: 2 },
};
/** A child of the root, with no status. */
const CHILD = { ...ROOT, spanId: "2222222222222222", parentSpanId: ROOT.spanId, status: undefined };

const bodyOf = (spans: unknown[]): unknown => ({
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: "jr2" } },
          { key: "service.namespace", value: { stringValue: "jr2" } },
          { key: "service.version", value: { stringValue: "1.2.3" } },
        ],
      },
      scopeSpans: [{ scope: { name: "jr2", version: "1.2.3" }, spans }],
    },
  ],
});

test("reads each span of an OTLP JSON body", () => {
  const [root, child] = readOtlp(JSON.parse(JSON.stringify(bodyOf([ROOT, CHILD]))));
  assert.equal(root!.traceId, ROOT.traceId);
  assert.equal(root!.parentSpanId, undefined);
  assert.equal(child!.parentSpanId, ROOT.spanId);
  assert.equal(child!.status, undefined);
  assert.equal(root!.name, "run review");
  assert.equal(root!.kind, 1);
  assert.equal(root!.start, 1_700_000_000_000_000_000n);
  assert.equal(root!.end, 1_700_000_000_250_000_000n);
  assert.deepEqual(root!.attributes, {
    "jr2.run.id": "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a",
    "jr2.usage.input_tokens": 100,
    "jr2.usage.cost_usd": 0.00045,
    "jr2.usage.complete": true,
    "error.type": "failed",
  });
  assert.deepEqual(root!.events, [
    { name: "state", at: 1_700_000_000_100_000_000n, attributes: { "jr2.state": "done" } },
  ]);
  assert.equal(root!.droppedEvents, 2);
  assert.deepEqual(root!.links, [{ traceId: "aa".repeat(16), spanId: "bb".repeat(8) }]);
  assert.equal(root!.status, 2);
  assert.deepEqual(root!.resource, { "service.name": "jr2", "service.namespace": "jr2", "service.version": "1.2.3" });
});

test("reads the body that the Orchestrator's encoder writes", () => {
  const root: Span = {
    kind: "run",
    traceId: "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a",
    spanId: "1111111111111111",
    name: "run review",
    start: 1_700_000_000_000,
    end: 1_700_000_000_250,
    attributes: {
      "jr2.run.id": { type: "string", value: "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a" },
      "jr2.usage.input_tokens": { type: "int", value: 100 },
      "jr2.usage.cost_usd": { type: "double", value: 0.00045 },
      "jr2.usage.complete": { type: "boolean", value: true },
      "error.type": { type: "string", value: "failed" },
    },
    events: [{ name: "state", at: 1_700_000_000_100, attributes: { "jr2.state": { type: "string", value: "done" } } }],
    droppedEvents: 2,
    links: [{ traceId: "aa".repeat(16), spanId: "bb".repeat(8) }],
  };
  const child: Span = {
    ...root,
    kind: "turn",
    spanId: "2222222222222222",
    parentSpanId: root.spanId,
    name: "turn coder",
    attributes: {},
    events: [],
    droppedEvents: 0,
    links: [],
  };
  const { body, encoded } = encodeSpans([root, child], { namespace: "jr2", version: "1.2.3" });
  assert.equal(encoded, 2);
  const [r, c] = readOtlp(JSON.parse(JSON.stringify(body)));
  assert.equal(r!.traceId, root.traceId);
  assert.equal(r!.parentSpanId, undefined);
  assert.equal(r!.name, "run review");
  assert.equal(r!.kind, 1);
  assert.equal(r!.start, 1_700_000_000_000_000_000n);
  assert.equal(r!.end, 1_700_000_000_250_000_000n);
  assert.deepEqual(r!.attributes, {
    "jr2.run.id": "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a",
    "jr2.usage.input_tokens": 100,
    "jr2.usage.cost_usd": 0.00045,
    "jr2.usage.complete": true,
    "error.type": "failed",
  });
  assert.deepEqual(r!.events, [{ name: "state", at: 1_700_000_000_100_000_000n, attributes: { "jr2.state": "done" } }]);
  assert.equal(r!.droppedEvents, 2);
  assert.deepEqual(r!.links, [{ traceId: "aa".repeat(16), spanId: "bb".repeat(8) }]);
  assert.equal(r!.status, 2);
  assert.deepEqual(r!.resource, { "service.name": "jr2", "service.namespace": "jr2", "service.version": "1.2.3" });
  assert.equal(c!.parentSpanId, root.spanId);
  assert.equal(c!.status, undefined);
  assert.equal(c!.name, "turn coder");
});

test("a body that is not an OTLP traces body throws", () => {
  assert.throws(() => readOtlp({}), /not an OTLP traces body/);
});

test("the collector keeps what a POST sends, and refuses a body that does not read", async () => {
  const collector = await startCollector();
  try {
    const ok = await fetch(`${collector.url}${TRACES_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(bodyOf([ROOT])),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {});
    const bad = await fetch(`${collector.url}${TRACES_PATH}`, { method: "POST", body: "{}" });
    assert.equal(bad.status, 400);
    await bad.text();
    assert.equal(collector.posts(), 2);
    assert.deepEqual(
      collector.spans().map((s) => s.spanId),
      [ROOT.spanId],
    );
  } finally {
    await collector.close();
  }
});

test("a collector that hangs answers nothing, and its close ends the request that it holds", async () => {
  const collector = await startCollector({ hang: true });
  const sent = fetch(`${collector.url}${TRACES_PATH}`, { method: "POST", body: "{}" }).then(
    () => "answered",
    () => "ended",
  );
  for (let i = 0; i < 100 && collector.posts() === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(collector.posts(), 1);
  const early = await Promise.race([sent, new Promise((r) => setTimeout(() => r("held"), 200))]);
  assert.equal(early, "held");
  await collector.close();
  assert.equal(await sent, "ended");
  assert.deepEqual(collector.spans(), []);
});
