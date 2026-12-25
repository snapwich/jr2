// The trace exporter (ADR-0087): the OTLP/HTTP JSON of a span against hand-written JSON, the URL
// rule, the bounded buffer, the batches, the retry rule, the count of each lost span and its two
// lines, a new endpoint or none at a publish, and the close.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTraceExporter,
  encodeSpans,
  TRACE_ANSWER_MAX_BYTES,
  TRACE_BACKOFF_MAX_MS,
  TRACE_BATCH_SPANS,
  TRACE_BUFFER_SPANS,
  TRACE_SEND_INTERVAL_MS,
  tracesUrl,
  type ExportTimer,
} from "../../src/telemetry/trace-export.ts";
import type { Span } from "../../src/telemetry/trace.ts";

const RESOURCE = { namespace: "jr2-team", version: "0.11.0" };
const T0 = Date.parse("2026-12-15T10:00:00.000Z");

const span = (n = 0, over: Partial<Span> = {}): Span => ({
  kind: "turn",
  traceId: "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a",
  spanId: (n + 1).toString(16).padStart(16, "0"),
  parentSpanId: "00000000000000aa",
  name: "turn coder",
  start: T0,
  end: T0 + 1500,
  attributes: {},
  events: [],
  droppedEvents: 0,
  links: [],
  ...over,
});

/** Timers that a test fires itself. */
function fakeTimers() {
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const timer: ExportTimer = (fn, ms) => {
    const t = { fn, ms, live: true };
    timers.push(t);
    return () => {
      t.live = false;
    };
  };
  const live = () => timers.filter((t) => t.live);
  const fire = () => {
    const t = live().at(-1);
    assert.ok(t, "a timer is set");
    t.live = false;
    t.fn();
    return t.ms;
  };
  return { timer, live, fire };
}

type Call = { url: string; body: { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> } };

/** A fetch that answers each call with the next of `answers` (a status, a Response, or "hang"). */
function fakeFetch(answers: Array<number | Response | "hang" | "throw">) {
  const calls: Call[] = [];
  const aborted: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    const answer = answers.shift() ?? 200;
    if (answer === "throw") throw new TypeError("fetch failed");
    if (answer === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted.push(String(input));
          reject(init.signal?.reason);
        });
      });
    }
    return typeof answer === "number" ? new Response(answer === 200 ? "{}" : "no", { status: answer }) : answer;
  }) as typeof fetch;
  const spansOf = (i: number) => calls[i]!.body.resourceSpans[0]!.scopeSpans[0]!.spans;
  return { fetch: f, calls, aborted, spansOf };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("tracesUrl joins /v1/traces to the path, or keeps a URL whose path ends in it", () => {
  assert.equal(tracesUrl("http://collector:4318"), "http://collector:4318/v1/traces");
  assert.equal(tracesUrl("http://collector:4318/"), "http://collector:4318/v1/traces");
  assert.equal(tracesUrl("http://h:4318/otlp"), "http://h:4318/otlp/v1/traces");
  assert.equal(tracesUrl("http://h:4318/otlp/"), "http://h:4318/otlp/v1/traces");
  assert.equal(tracesUrl("https://h/v1/traces"), "https://h/v1/traces");
  assert.equal(tracesUrl("http://traces"), "http://traces/v1/traces");
});

test("encodeSpans gives the OTLP/HTTP JSON of a span, as written by hand", () => {
  const root = span(0, {
    kind: "run",
    spanId: "1111111111111111",
    parentSpanId: undefined,
    name: "run ticket",
    attributes: {
      "jr2.run.id": { type: "string", value: "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a" },
      "jr2.usage.input_tokens": { type: "int", value: 100 },
      "jr2.usage.cost_usd": { type: "double", value: 0.00045 },
      "jr2.usage.complete": { type: "boolean", value: true },
      "error.type": { type: "string", value: "failed" },
    },
    events: [{ name: "state", at: T0 + 1, attributes: { "jr2.state": { type: "string", value: "review" } } }],
    droppedEvents: 3,
    links: [{ traceId: "22222222222222222222222222222222", spanId: "3333333333333333" }],
  });
  const child = span(0, {
    spanId: "4444444444444444",
    parentSpanId: "1111111111111111",
    attributes: {
      "jr2.usage.cost_usd": { type: "double", value: Number.NaN },
      "jr2.usage.output_tokens": { type: "int", value: Number.POSITIVE_INFINITY },
    },
  });
  const { body, encoded } = encodeSpans([root, child], RESOURCE);
  assert.equal(encoded, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(body)), {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "jr2" } },
            { key: "service.namespace", value: { stringValue: "jr2-team" } },
            { key: "service.version", value: { stringValue: "0.11.0" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "jr2", version: "0.11.0" },
            spans: [
              {
                traceId: "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a",
                spanId: "1111111111111111",
                name: "run ticket",
                kind: 1,
                startTimeUnixNano: "1797328800000000000",
                endTimeUnixNano: "1797328801500000000",
                attributes: [
                  { key: "jr2.run.id", value: { stringValue: "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a" } },
                  { key: "jr2.usage.input_tokens", value: { intValue: "100" } },
                  { key: "jr2.usage.cost_usd", value: { doubleValue: 0.00045 } },
                  { key: "jr2.usage.complete", value: { boolValue: true } },
                  { key: "error.type", value: { stringValue: "failed" } },
                ],
                events: [
                  {
                    timeUnixNano: "1797328800001000000",
                    name: "state",
                    attributes: [{ key: "jr2.state", value: { stringValue: "review" } }],
                  },
                ],
                droppedEventsCount: 3,
                links: [{ traceId: "22222222222222222222222222222222", spanId: "3333333333333333", attributes: [] }],
                status: { code: 2 },
              },
              {
                traceId: "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a",
                spanId: "4444444444444444",
                parentSpanId: "1111111111111111",
                name: "turn coder",
                kind: 1,
                startTimeUnixNano: "1797328800000000000",
                endTimeUnixNano: "1797328801500000000",
                attributes: [],
                events: [],
                droppedEventsCount: 0,
                links: [],
              },
            ],
          },
        ],
      },
    ],
  });
  // A non-finite number never reaches the JSON as `null`.
  assert.ok(!JSON.stringify(body).includes("null"));
});

test("encodeSpans leaves out a span with a time that is not finite, and a resource with no namespace has none", () => {
  const { body, encoded } = encodeSpans([span(0, { end: Number.NaN }), span(1)], { version: "0.11.0" });
  assert.equal(encoded, 1);
  const text = JSON.stringify(body);
  assert.ok(!text.includes("service.namespace"));
  assert.ok(!text.includes("null"));
});

test("a span waits for the 2 s timer, and a full batch goes at once; one POST at a time", async () => {
  const timers = fakeTimers();
  const f = fakeFetch(["hang"]);
  const ex = createTraceExporter({
    endpoint: "http://c:4318",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
  });
  ex.add(span(0));
  assert.equal(f.calls.length, 0);
  assert.equal(timers.live().length, 1);
  assert.equal(timers.live()[0]!.ms, TRACE_SEND_INTERVAL_MS);
  for (let i = 1; i < TRACE_BATCH_SPANS + 10; i++) ex.add(span(i));
  // The 256th span sends a full batch at once.
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.url, "http://c:4318/v1/traces");
  assert.equal(f.spansOf(0).length, TRACE_BATCH_SPANS);
  // The POST hangs: no second POST starts.
  for (let i = 0; i < TRACE_BATCH_SPANS; i++) ex.add(span(1000 + i));
  assert.equal(f.calls.length, 1);
  assert.equal(ex.held(), 2 * TRACE_BATCH_SPANS + 10);
  await ex.close();
});

test("after a success the rest goes at the next timer, and nothing is lost", async () => {
  const timers = fakeTimers();
  const f = fakeFetch([200, 200]);
  const lines: string[] = [];
  const ex = createTraceExporter({
    endpoint: "http://c:4318",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: (l) => lines.push(l),
  });
  for (let i = 0; i < TRACE_BATCH_SPANS + 3; i++) ex.add(span(i));
  await settle();
  assert.equal(timers.fire(), TRACE_SEND_INTERVAL_MS);
  await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.spansOf(1).length, 3);
  assert.equal(ex.held(), 0);
  assert.equal(ex.dropped(), 0);
  assert.deepEqual(lines, []);
});

test("429, 502, 503, 504, a network error and a timeout keep the batch and back off to 30 s", async () => {
  const timers = fakeTimers();
  const f = fakeFetch([503, 429, "throw", 502, 504, 503, 503, 200]);
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: () => {},
  });
  ex.add(span(0));
  const waits: number[] = [];
  waits.push(timers.fire());
  for (let i = 0; i < 7; i++) {
    await settle();
    waits.push(timers.fire());
  }
  await settle();
  assert.deepEqual(waits, [2_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  assert.equal(f.calls.length, 8);
  // The same span each time.
  for (let i = 0; i < 8; i++) assert.deepEqual(f.spansOf(i), f.spansOf(0));
  assert.equal(ex.held(), 0);
  assert.equal(ex.dropped(), 0);
  assert.equal(TRACE_BACKOFF_MAX_MS, 30_000);
});

test("a hung endpoint holds nothing: the POST times out, add never waits, and the buffer bounds the spans", async () => {
  const timers = fakeTimers();
  const f = fakeFetch(["hang"]);
  const lines: string[] = [];
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    timeoutMs: 20,
    log: (l) => lines.push(l),
  });
  const started = performance.now();
  for (let i = 0; i < TRACE_BUFFER_SPANS + 5; i++) ex.add(span(i));
  assert.ok(performance.now() - started < 1_000);
  assert.equal(ex.held(), TRACE_BUFFER_SPANS);
  assert.equal(ex.dropped(), 5);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^jr2\.orchestrator action=spans-dropped reason=full spans=1$/);
  // The timeout aborts the hung POST; the batch waits for its retry.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(f.aborted.length, 1);
  assert.equal(ex.held(), TRACE_BUFFER_SPANS);
  assert.equal(timers.live().at(-1)!.ms, TRACE_SEND_INTERVAL_MS);
  await ex.close();
});

test("another status drops the batch and counts it; the first loss of a streak prints one line, a send that works prints one", async () => {
  const timers = fakeTimers();
  const f = fakeFetch([400, 413, 200]);
  const lines: string[] = [];
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: (l) => lines.push(l),
  });
  ex.add(span(0));
  ex.add(span(1));
  timers.fire();
  await settle();
  assert.equal(ex.dropped(), 2);
  assert.equal(ex.held(), 0);
  ex.add(span(2));
  timers.fire();
  await settle();
  assert.equal(ex.dropped(), 3);
  ex.add(span(3));
  timers.fire();
  await settle();
  assert.deepEqual(lines, [
    "jr2.orchestrator action=spans-dropped reason=refused spans=2 status=400",
    "jr2.orchestrator action=spans-resumed dropped=3",
  ]);
});

test("the rejectedSpans of a partial success are counted", async () => {
  const timers = fakeTimers();
  const answer = new Response(JSON.stringify({ partialSuccess: { rejectedSpans: "2", errorMessage: "x" } }));
  const f = fakeFetch([answer]);
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: () => {},
  });
  for (let i = 0; i < 3; i++) ex.add(span(i));
  timers.fire();
  await settle();
  assert.equal(ex.dropped(), 2);
  assert.equal(ex.held(), 0);
});

test("each answer's body is read or cancelled", async () => {
  const timers = fakeTimers();
  let cancelled = 0;
  let pulled = 0;
  const body = () =>
    new ReadableStream({
      pull(c) {
        pulled++;
        c.enqueue(new TextEncoder().encode("{}"));
        c.close();
      },
      cancel() {
        cancelled++;
      },
    });
  const f = fakeFetch([new Response(body(), { status: 400 }), new Response(body(), { status: 200 })]);
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: () => {},
  });
  ex.add(span(0));
  timers.fire();
  await settle();
  ex.add(span(1));
  timers.fire();
  await settle();
  await settle();
  assert.equal(cancelled, 1);
  assert.ok(pulled >= 1);
});

test("with no endpoint nothing is sent: each span is lost and counted", async () => {
  const timers = fakeTimers();
  const f = fakeFetch([]);
  const ex = createTraceExporter({ resource: RESOURCE, fetch: f.fetch, timer: timers.timer, log: () => {} });
  ex.add(span(0));
  ex.add(span(1));
  assert.equal(timers.live().length, 0);
  await ex.close();
  assert.equal(f.calls.length, 0);
  assert.equal(ex.dropped(), 2);
});

test("a new endpoint at a publish aborts the POST in flight and sends what waits there", async () => {
  const timers = fakeTimers();
  const f = fakeFetch(["hang", 200]);
  const ex = createTraceExporter({
    endpoint: "http://old",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: () => {},
  });
  ex.add(span(0));
  timers.fire();
  ex.add(span(1));
  ex.setEndpoint("http://new:4318/");
  assert.deepEqual(f.aborted, ["http://old/v1/traces"]);
  // The same endpoint again changes nothing.
  ex.setEndpoint("http://new:4318");
  timers.fire();
  await settle();
  assert.equal(f.calls[1]!.url, "http://new:4318/v1/traces");
  // The aborted batch goes first, the next spans with the next send.
  assert.equal(f.spansOf(1).length, 1);
  assert.equal(ex.held(), 1);
  assert.equal(ex.dropped(), 0);
  await ex.close();
});

test("a publish that removes the endpoint stops the sends and counts what waits", async () => {
  const timers = fakeTimers();
  const f = fakeFetch(["hang"]);
  const lines: string[] = [];
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: (l) => lines.push(l),
  });
  ex.add(span(0));
  timers.fire();
  ex.add(span(1));
  ex.add(span(2));
  ex.setEndpoint(undefined);
  assert.equal(f.aborted.length, 1);
  assert.equal(ex.held(), 0);
  assert.equal(ex.dropped(), 3);
  assert.deepEqual(lines, ["jr2.orchestrator action=spans-dropped reason=removed spans=3"]);
  assert.equal(timers.live().length, 0);
  await settle();
  assert.equal(f.calls.length, 1);
});

test("close aborts the POST in flight and sends what waits in batches, one after the other; what it cannot send is counted", async () => {
  {
    const timers = fakeTimers();
    const f = fakeFetch(["hang", 200, 200, 200]);
    const ex = createTraceExporter({
      endpoint: "http://c",
      resource: RESOURCE,
      fetch: f.fetch,
      timer: timers.timer,
      log: () => {},
    });
    ex.add(span(0));
    timers.fire();
    // The POST of span 0 hangs; 600 more wait.
    for (let i = 1; i <= 600; i++) ex.add(span(i));
    await ex.close();
    assert.equal(f.aborted.length, 1);
    // The batch in flight goes again first, then the queue, at most 256 a POST, in order.
    const sizes = f.calls.slice(1).map((_c, i) => f.spansOf(i + 1).length);
    assert.deepEqual(sizes, [256, 256, 89]);
    const ids = f.calls.slice(1).flatMap((_c, i) => f.spansOf(i + 1).map((s) => (s as { spanId: string }).spanId));
    assert.deepEqual(
      ids,
      Array.from({ length: 601 }, (_x, n) => (n + 1).toString(16).padStart(16, "0")),
    );
    assert.equal(timers.live().length, 0);
    assert.equal(ex.dropped(), 0);
    // After the close a span is lost.
    ex.add(span(3));
    assert.equal(ex.dropped(), 1);
    assert.equal(f.calls.length, 4);
  }
  {
    // A batch that fails is counted, and the next batch still goes.
    const f = fakeFetch([503, 200]);
    const ex = createTraceExporter({
      endpoint: "http://c",
      resource: RESOURCE,
      fetch: f.fetch,
      timer: fakeTimers().timer,
      log: () => {},
    });
    for (let i = 0; i < TRACE_BATCH_SPANS + 4; i++) ex.add(span(i));
    // The full batch went at once and answered 503; it waits for its retry with the 4 others.
    await settle();
    await ex.close();
    assert.deepEqual(
      f.calls.map((_c, i) => f.spansOf(i).length),
      [256, 256, 4],
    );
    assert.equal(ex.dropped(), 0);
  }
  {
    const f = fakeFetch([503, 503, 200]);
    const ex = createTraceExporter({
      endpoint: "http://c",
      resource: RESOURCE,
      fetch: f.fetch,
      timer: fakeTimers().timer,
      log: () => {},
    });
    for (let i = 0; i < TRACE_BATCH_SPANS + 4; i++) ex.add(span(i));
    await settle();
    await ex.close();
    // At the close the first batch fails again (counted), and the rest goes.
    assert.equal(f.calls.length, 3);
    assert.equal(ex.dropped(), TRACE_BATCH_SPANS);
  }
  {
    // What waits when the bound passes is counted: a hung POST holds the close only to its bound.
    const timers = fakeTimers();
    const f = fakeFetch(["hang", "hang", "hang"]);
    const ex = createTraceExporter({
      endpoint: "http://c",
      resource: RESOURCE,
      fetch: f.fetch,
      timer: timers.timer,
      closeTimeoutMs: 20,
      log: () => {},
    });
    for (let i = 0; i < 2 * TRACE_BATCH_SPANS + 2; i++) ex.add(span(i));
    // Two full batches: the first is in flight (hung), the second waits.
    const started = performance.now();
    await ex.close();
    assert.ok(performance.now() - started < 1_000);
    // One POST of the close, at the bound; nothing more starts after it.
    assert.equal(f.calls.length, 2);
    assert.equal(ex.dropped(), 2 * TRACE_BATCH_SPANS + 2);
  }
});

test("in a backoff, a span that comes does not move the retry: one timer, and its fire retries", async () => {
  const timers = fakeTimers();
  const f = fakeFetch([503, 200]);
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: () => {},
  });
  ex.add(span(0));
  timers.fire();
  await settle();
  // The 503 set the backoff's timer.
  assert.equal(timers.live().length, 1);
  const first = timers.live()[0];
  for (let i = 1; i <= 5; i++) ex.add(span(i));
  assert.equal(timers.live().length, 1);
  assert.equal(timers.live()[0], first);
  timers.fire();
  await settle();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.spansOf(1), f.spansOf(0));
});

test("a span that cannot be encoded is counted once, not at each retry, removal or close", async () => {
  const timers = fakeTimers();
  const f = fakeFetch([503, 503, 503]);
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: () => {},
  });
  ex.add(span(0, { start: Number.NaN }));
  ex.add(span(1));
  assert.equal(ex.dropped(), 1);
  assert.equal(ex.held(), 1);
  for (let i = 0; i < 3; i++) {
    timers.fire();
    await settle();
  }
  assert.equal(f.calls.length, 3);
  assert.equal(ex.dropped(), 1);
  ex.setEndpoint(undefined);
  // The removal counts the one good span.
  assert.equal(ex.dropped(), 2);
  await ex.close();
  assert.equal(ex.dropped(), 2);
});

test("M-5: a redirect is not followed: a 3xx drops its batch as a refusal that names the status (ADR-0087)", async () => {
  const timers = fakeTimers();
  const inits: Array<RequestInit | undefined> = [];
  const f = (async (_input: string | URL | Request, init?: RequestInit) => {
    inits.push(init);
    return new Response(null, { status: 307, headers: { location: "http://elsewhere/other-target" } });
  }) as typeof fetch;
  const lines: string[] = [];
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f,
    timer: timers.timer,
    log: (l) => lines.push(l),
  });
  ex.add(span(0));
  timers.fire();
  await settle();
  assert.equal(inits.length, 1, "one POST, to the endpoint of the config");
  assert.equal(inits[0]?.redirect, "manual");
  assert.equal(ex.dropped(), 1);
  assert.equal(ex.held(), 0, "a redirect is not tried again");
  assert.deepEqual(lines, ["jr2.orchestrator action=spans-dropped reason=refused spans=1 status=307"]);
});

test("M-5: a real 307 from a listener is not followed (ADR-0087)", async () => {
  const { createServer } = await import("node:http");
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    req.resume();
    if (req.url === "/v1/traces") res.writeHead(307, { location: "/other-target" }).end();
    else res.writeHead(200).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const timers = fakeTimers();
  const ex = createTraceExporter({
    endpoint: `http://127.0.0.1:${port}`,
    resource: RESOURCE,
    timer: timers.timer,
    log: () => {},
  });
  ex.add(span(0));
  timers.fire();
  for (let i = 0; i < 50 && ex.held() > 0; i++) await new Promise((r) => setTimeout(r, 10));
  server.close();
  assert.deepEqual(hits, ["/v1/traces"]);
  assert.equal(ex.dropped(), 1);
});

test("M-5: the exporter reads at most 64 KiB of an answer, and then cancels the body (ADR-0087)", async () => {
  const timers = fakeTimers();
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(16 * 1024).fill(0x20);
  const endless = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled += chunk.byteLength;
      c.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const f = fakeFetch([new Response(endless, { status: 200 })]);
  const ex = createTraceExporter({
    endpoint: "http://c",
    resource: RESOURCE,
    fetch: f.fetch,
    timer: timers.timer,
    log: () => {},
  });
  ex.add(span(0));
  timers.fire();
  for (let i = 0; i < 20 && ex.held() > 0; i++) await settle();
  assert.ok(cancelled, "the body is cancelled");
  assert.ok(pulled <= TRACE_ANSWER_MAX_BYTES + 3 * chunk.byteLength, `pulled ${pulled} bytes`);
  assert.equal(ex.held(), 0, "the batch counts as sent");
  assert.equal(ex.dropped(), 0, "with no span rejected");
});
