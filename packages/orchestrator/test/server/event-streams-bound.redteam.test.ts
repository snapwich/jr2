// REDTEAM B-3 (fix): the event streams have one total bound, and the open band (no token) holds at
// most its own part of it. Before the fix, `GET /workflows/:name/events` took any number of streams
// with no token, and 18 310 of them ended the process in under 10 s. Past the bound a stream is 503
// with `retry-after`; a stream that ends gives its place back. The API listener has a bound on its
// connections and on the time of a request (M-6).

import { test } from "node:test";
import assert from "node:assert/strict";
import { RunHost } from "../../src/runs/run-host.ts";
import { createApp, EVENT_STREAMS_MAX, OPEN_EVENT_STREAMS_MAX } from "../../src/server/http.ts";
import { API_LISTENER_TIMEOUTS, API_MAX_CONNECTIONS } from "../../src/server/instance.ts";
import { codingDef, mkStore, MockFlueClient } from "../_fixtures.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("REDTEAM B-3: the open band holds its part of the streams, every band the total, and an ended stream gives its place back", async () => {
  const host = new RunHost({ store: await mkStore() });
  host.register(codingDef(new Map<string, MockFlueClient>()));
  const app = createApp(host, undefined, { streams: { max: 3, openMax: 2 }, pingMs: 60_000 });
  const { runId } = await host.start("coding", { sandbox: "ws-1" });

  const a = await app.request("/workflows/coding/events");
  const b = await app.request("/workflows/any-name/events");
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const c = await app.request("/workflows/coding/events");
  assert.equal(c.status, 503, "the open band's part is full");
  assert.equal(c.headers.get("retry-after"), "5");
  assert.match(((await c.json()) as { error: string }).error, /2 event streams with no token, the most that it holds/);
  // A Caller's stream still has a place.
  const d = await app.request(`/runs/${runId}/events`);
  assert.equal(d.status, 200);
  const e = await app.request(`/runs/${runId}/events`);
  assert.equal(e.status, 503, "the total is full");
  assert.match(((await e.json()) as { error: string }).error, /3 event streams, the most that it holds/);
  // A client that goes gives its place back.
  await a.body?.cancel();
  await settle();
  await settle();
  const f = await app.request("/workflows/coding/events");
  assert.equal(f.status, 200);
  for (const r of [b, d, f]) await r.body?.cancel();
  await host.close();
});

test("REDTEAM B-3, M-6: the bounds of the API listener", () => {
  assert.equal(EVENT_STREAMS_MAX, 2048);
  assert.equal(OPEN_EVENT_STREAMS_MAX, 1024);
  assert.ok(API_MAX_CONNECTIONS > EVENT_STREAMS_MAX, "the CLI's and the Console's requests get in beside the streams");
  assert.deepEqual(API_LISTENER_TIMEOUTS, { headersTimeout: 10_000, requestTimeout: 300_000 });
});
