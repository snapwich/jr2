// REDTEAM M-4 (fix): each body route reads its body with a bound, as the Hook's door does
// (`limitedBody`). Before the fix, a Caller with `answer`, `cancel` or `start` for one Workflow sent
// 900 MB to its route and the Orchestrator was OOMKilled, because the route read the whole body
// before any check could refuse it. Each test sends a body with no end (no `content-length`) and
// one that declares a length above the bound: the route answers 413 and reads at most the bound
// (and one chunk) of it. The control: a body under the bound still goes through.

import { test } from "node:test";
import assert from "node:assert/strict";
import { RunHost } from "../../src/runs/run-host.ts";
import {
  createApp,
  CHART_BODY_MAX,
  GATE_BODY_MAX,
  PICK_BODY_MAX,
  RUN_EVENT_BODY_MAX,
  START_BODY_MAX,
  STEERING_BODY_MAX,
} from "../../src/server/http.ts";
import { callerTokenDigest, createAuthenticator, mintCallerToken, mintInstanceToken } from "../../src/config/tokens.ts";
import { admittedIid, codingDef, gatedDef, mkStore, MockFlueClient } from "../_fixtures.ts";
import { ConversationStore } from "../../src/runs/conversations.ts";

const KEY = Buffer.alloc(32, 9);
const INSTANCE = mintInstanceToken();
const ANSWERER = mintCallerToken();
const CANCELLER = mintCallerToken();
const STARTER = mintCallerToken();
const STEERER = mintCallerToken();

const CHUNK = 64 * 1024;

/** A body with no end, which counts what was pulled from it. */
function endless() {
  const seen = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(CHUNK).fill(0x20);
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      seen.pulled += CHUNK;
      c.enqueue(chunk);
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { stream, seen };
}

async function mkApp() {
  const host = new RunHost({ store: await mkStore() });
  const clients = new Map<string, MockFlueClient>();
  host.register(codingDef(clients));
  host.register(gatedDef());
  const auth = createAuthenticator({
    instanceToken: INSTANCE,
    signingKey: KEY,
    namedTokens: () => [
      // The narrowest parties of M-4 (I.md, section 2): one scope for one Workflow, or one Gate.
      { name: "answerer", digest: callerTokenDigest(ANSWERER), may: { answer: ["gated"] } },
      { name: "canceller", digest: callerTokenDigest(CANCELLER), may: { cancel: ["gated"] } },
      { name: "starter", digest: callerTokenDigest(STARTER), may: { start: ["coding"] } },
      { name: "steerer", digest: callerTokenDigest(STEERER), may: { steer: ["coding"], read: ["coding"] } },
    ],
  });
  return { host, clients, app: createApp(host, auth) };
}

/** Send an endless body to `path` as `token`; the answer and what the route pulled of the body. */
async function flood(
  app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  path: string,
  token: string,
  method = "POST",
) {
  const { stream, seen } = endless();
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: stream,
    duplex: "half",
  } as RequestInit);
  return { res, seen };
}

/** A body that declares a length above `max`: nothing of it is read. */
async function declared(
  app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  path: string,
  token: string,
  max: number,
  method = "POST",
) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "content-length": String(max + 1),
    },
    body: "{}",
  });
}

function assertBounded(res: Response, seen: { pulled: number; cancelled: boolean }, max: number, what: string) {
  assert.equal(res.status, 413, `${what}: 413`);
  assert.ok(seen.pulled <= max + 2 * CHUNK, `${what}: the route pulled ${seen.pulled} bytes, its bound is ${max}`);
  assert.ok(seen.cancelled, `${what}: the rest of the body is cancelled`);
}

test("REDTEAM M-4: a Gate answer is read with its bound, for a run that does not exist too", async () => {
  const { app } = await mkApp();
  const { res, seen } = await flood(app, "/runs/no-such-run/gates/x/events", ANSWERER);
  assertBounded(res, seen, GATE_BODY_MAX, "Gate");
  assert.match(((await res.json()) as { error: string }).error, /larger than 4194304 bytes/);
  assert.equal((await declared(app, "/runs/no-such-run/gates/x/events", ANSWERER, GATE_BODY_MAX)).status, 413);
  // The control: a small body to a run that does not exist is still its 404.
  const small = await app.request("/runs/no-such-run/gates/x/events", {
    method: "POST",
    headers: { authorization: `Bearer ${ANSWERER}` },
    body: JSON.stringify({ type: "x" }),
  });
  assert.equal(small.status, 404);
});

test("REDTEAM M-4: a run event is read with its bound, for a run that does not exist too", async () => {
  const { app } = await mkApp();
  const { res, seen } = await flood(app, "/runs/no-such-run/events", CANCELLER);
  assertBounded(res, seen, RUN_EVENT_BODY_MAX, "cancel");
});

test("REDTEAM M-4: a start is read with its bound, after the scope check", async () => {
  const { app } = await mkApp();
  const { res, seen } = await flood(app, "/workflows/coding/runs", STARTER);
  assertBounded(res, seen, START_BODY_MAX, "start");
  assert.equal((await declared(app, "/workflows/coding/runs", STARTER, START_BODY_MAX)).status, 413);
  // Another Workflow is refused before the body, as before.
  const other = await flood(app, "/workflows/gated/runs", STARTER);
  assert.equal(other.res.status, 403);
  // The control: a start under the bound starts.
  const ok = await app.request("/workflows/coding/runs", {
    method: "POST",
    headers: { authorization: `Bearer ${STARTER}` },
    body: JSON.stringify({ sandbox: "ws-1", note: "x".repeat(1024 * 1024) }),
  });
  assert.equal(ok.status, 201);
});

test("REDTEAM M-4: a Steering message is read with its bound", async () => {
  const { app, host } = await mkApp();
  const { runId } = await host.start("coding", { sandbox: "ws-1" });
  const { res, seen } = await flood(app, `/runs/${runId}/steering`, STEERER);
  assertBounded(res, seen, STEERING_BODY_MAX, "steering");
});

test("REDTEAM M-4: a named Chart is read with its bound", async () => {
  const { app } = await mkApp();
  const { res } = await flood(app, "/workflows/w/charts/c", INSTANCE, "PUT");
  // This app keeps no named Charts, so the route answers 404 before any read.
  assert.equal(res.status, 404);
  assert.equal(CHART_BODY_MAX, 2 * 1024 * 1024);
});

test("REDTEAM M-4: the Agent's pick and a conversation's batch are read with their bounds", async () => {
  // No authenticator: the seam of the routes themselves (http.test.ts's mode).
  const host = new RunHost({ store: await mkStore() });
  const clients = new Map<string, MockFlueClient>();
  host.register(codingDef(clients));
  const conversations = new ConversationStore(":memory:");
  const app = createApp(host, undefined, { conversations });
  const { instanceId } = await host.start("coding", { sandbox: "ws-1" });
  const iid = await admittedIid(clients.get(instanceId)!);
  const pick = await flood(app, `/agents/${encodeURIComponent(iid)}/events`, "x");
  assertBounded(pick.res, pick.seen, PICK_BODY_MAX, "pick");
  assert.match(
    ((await pick.res.json()) as { error: string }).error,
    /^the pick is larger than 8388608 bytes, the most that is read; nothing was delivered$/,
  );
  const batch = await flood(app, `/agents/${encodeURIComponent(iid)}/conversation`, "x");
  assertBounded(batch.res, batch.seen, 4 * 1024 * 1024, "conversation");
  assert.match(((await batch.res.json()) as { error: string }).error, /send fewer entries/);
  conversations.close();
});
