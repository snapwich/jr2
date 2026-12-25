// A conversation's lifetime on the Harness (ADR-0031): persisted to a directory as it goes and
// rebuilt from it on boot, freed when the Orchestrator's live set stops naming it, and drained on
// SIGTERM. Socket-free like `app.test.ts` — a "restart" is a second app over the same directory —
// except the listen's own fault, which needs a port another listener holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Agent, createServer as createHttpServer, request } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessServer, type ConversationSeat, type HarnessAppDeps } from "../../src/server/app.ts";
import { conversationDir } from "../../src/engine/record.ts";
import { listenFault, serveHarness, spareLands } from "../../src/server/serve.ts";
import type { AgentDefinition } from "@jr2/agent-protocol/wire";
import {
  SUBMISSION_HARNESS_RESTARTED,
  SUBMISSION_RESTARTED_MESSAGE,
  type HistoryView,
  type LiveSetRequest,
  type StreamEvent,
} from "@jr2/agent-protocol/wire";

const DECISIONER: AgentDefinition = { model: "faux/model", instructions: "decide", workspace: "none" };

type Run = { seat: ConversationSeat; message: string; resolve: () => void; reject: (err: unknown) => void };

/** A Harness over `dir` whose turns park until the test settles them. Each turn says its prompt
 * back through the seat, as the real turn loop reports what was said. */
function harnessOver(dir: string | undefined, overrides?: Partial<HarnessAppDeps>) {
  const runs: Run[] = [];
  const seats: ConversationSeat[] = [];
  const boot: string[] = [];
  const server = harnessServer({
    longPollMs: 25,
    ...(dir ? { conversationsDir: dir } : {}),
    bootOut: { write: (chunk: string) => void boot.push(chunk) },
    runSubmissionFor: (seat) => {
      seats.push(seat);
      return (submission, signal) =>
        new Promise<void>((resolve, reject) => {
          seat.appendMessage({ role: "user", text: submission.message });
          runs.push({ seat, message: submission.message, resolve, reject });
          signal.addEventListener("abort", () => reject(new Error("swept")), { once: true });
        });
    },
    ...overrides,
  });
  return { ...server, runs, seats, boot };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const scratch = () => mkdtempSync(join(tmpdir(), "jr2-conversations-"));

async function admit(app: ReturnType<typeof harnessOver>["app"], path: string, message = "go") {
  const res = await app.request(path, {
    method: "POST",
    body: JSON.stringify({ message, definition: DECISIONER }),
    headers: { "content-type": "application/json" },
  });
  return res;
}

async function admitted(app: ReturnType<typeof harnessOver>["app"], path: string, message = "go") {
  const res = await admit(app, path, message);
  assert.equal(res.status, 200);
  return (await res.json()) as { offset: string; submissionId: string };
}

async function history(app: ReturnType<typeof harnessOver>["app"], path: string): Promise<HistoryView> {
  const res = await app.request(`${path}?view=history`);
  assert.equal(res.status, 200);
  return (await res.json()) as HistoryView;
}

async function stream(app: ReturnType<typeof harnessOver>["app"], path: string, offset = "0") {
  const res = await app.request(`${path}?offset=${offset}`);
  assert.equal(res.status, 200);
  return (await res.json()) as StreamEvent[];
}

async function statement(app: ReturnType<typeof harnessOver>["app"], body: LiveSetRequest | unknown) {
  return app.request("/agents", {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

// ---- persisted, and rebuilt on boot --------------------------------------------------------------

test("a rebuilt conversation reads as it was written: the stream, the messages, the settlements", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  // An iid is hierarchical (ADR-0015), and a path segment must not be one.
  const path = `/agents/decider/${encodeURIComponent("run-1/machine.deciding/decider/s1")}`;
  await admitted(before.app, path, "one");
  await flush();
  before.runs[0]!.resolve();
  await flush();
  const written = { stream: await stream(before.app, path), history: await history(before.app, path) };
  assert.equal(written.history.settlements.length, 1);

  const after = harnessOver(dir);
  assert.deepEqual(await stream(after.app, path), written.stream);
  assert.deepEqual(await history(after.app, path), written.history);
  assert.deepEqual(after.boot, [], "nothing unreadable");
  // Nothing re-runs on boot: a Turn is continued by the NEXT Submission.
  assert.equal(after.runs.length, 0);
});

test("a Submission in flight at the restart settles failed on the rebuilt stream, naming the restart", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  const path = "/agents/decider/i1";
  await admitted(before.app, path, "one");
  await flush();
  before.runs[0]!.resolve();
  await flush();
  const running = await admitted(before.app, path, "two");
  const queued = await admitted(before.app, path, "three");
  await flush();
  // The process dies here: "two" is running, "three" is queued behind it.

  const after = harnessOver(dir, { boot: "boot-2" });
  // The re-attached `wait` reads from the offset its Admission carried — and finds a Settlement.
  // It names the Harness that settled it, so the Orchestrator counts this restart once (ADR-0087).
  const settled = (await stream(after.app, path, running.offset)).filter((e) => e.type === "submission-settled");
  const restarted = { type: SUBMISSION_HARNESS_RESTARTED, message: SUBMISSION_RESTARTED_MESSAGE, boot: "boot-2" };
  assert.deepEqual(
    settled.map((e) => ({ submissionId: e.submissionId, outcome: e.outcome, error: e.error })),
    [
      { submissionId: running.submissionId, outcome: "failed", error: restarted },
      { submissionId: queued.submissionId, outcome: "failed", error: restarted },
    ],
  );
  assert.deepEqual(
    (await history(after.app, path)).settlements.map((s) => s.outcome),
    ["completed", "failed", "failed"],
  );
  // The Usage of a rebuilt Submission was lost with the process: its Settlement carries no `usage`,
  // so the Orchestrator counts it as not known. The one that settled before keeps its zeros.
  assert.deepEqual(
    (await history(after.app, path)).settlements.map((s) => "usage" in s),
    [true, false, false],
  );
  assert.ok(settled.every((e) => !("usage" in e)));

  // The next Submission continues the conversation, with a Submission id of its own.
  const next = await admitted(after.app, path, "four");
  assert.ok(![running.submissionId, queued.submissionId].includes(next.submissionId));
  await flush();
  assert.equal(after.runs[0]?.message, "four");
  // The failed settlements are in the record: a third boot does not settle them again.
  after.runs[0]!.resolve();
  await flush();
  const third = harnessOver(dir);
  assert.deepEqual(
    (await history(third.app, path)).settlements.map((s) => s.outcome),
    ["completed", "failed", "failed", "completed"],
  );
});

test("the engine seat: a directory the engine names, beside the record, and the record's messages", async () => {
  const dir = scratch();
  const harness = harnessOver(dir);
  await admitted(harness.app, "/agents/decider/i1", "hello");
  await flush();
  const engine = harness.seats[0]!.engineSeat;
  assert.equal(engine.dir("pi"), join(conversationDir(dir, "decider", "i1"), "engine", "pi"));
  assert.deepEqual(engine.history(), [{ role: "user", text: "hello" }]);
  // Rebuilt, the engine gets the same directory and the history the record kept.
  const after = harnessOver(dir);
  await admitted(after.app, "/agents/decider/i1", "again");
  await flush();
  assert.equal(after.seats[0]!.engineSeat.dir("pi"), engine.dir("pi"));
  assert.deepEqual(after.seats[0]!.engineSeat.history(), [
    { role: "user", text: "hello" },
    { role: "user", text: "again" },
  ]);
});

test("no directory, no persistence: the engine keeps its part in memory, and a restart forgets", async () => {
  const harness = harnessOver(undefined);
  await admitted(harness.app, "/agents/decider/i1");
  await flush();
  assert.equal(harness.seats[0]!.engineSeat.dir("pi"), undefined);
  assert.equal((await harness.app.request("/agents/decider/i1")).status, 200);
  assert.equal((await harnessOver(undefined).app.request("/agents/decider/i1")).status, 404);
});

test("after a restart, an admission for a kept conversation admits on one the rebuild read back, and is 404 on one it lost (ADR-0062)", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  await admitted(before.app, "/agents/decider/good");
  await admitted(before.app, "/agents/decider/bad");
  await flush();
  writeFileSync(join(conversationDir(dir, "decider", "bad"), "record", "stream.jsonl"), "{not json\n");

  const after = harnessOver(dir);
  const kept = (path: string) =>
    after.app.request(path, {
      method: "POST",
      body: JSON.stringify({ message: "continue", definition: DECISIONER, kept: true }),
      headers: { "content-type": "application/json" },
    });
  assert.equal((await kept("/agents/decider/good")).status, 200);
  assert.equal((await kept("/agents/decider/bad")).status, 404);
  assert.equal((await after.app.request("/agents/decider/bad")).status, 404, "the lost one is not seated");
  // An admission that is not for a kept conversation seats a new one, as before.
  await admitted(after.app, "/agents/decider/bad", "fresh");
});

test("an unreadable record is said and skipped; the rest rebuild; a new admission starts it over", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  await admitted(before.app, "/agents/decider/good");
  await admitted(before.app, "/agents/decider/bad");
  await flush();
  writeFileSync(join(conversationDir(dir, "decider", "bad"), "record", "stream.jsonl"), "{not json\n");

  const after = harnessOver(dir);
  assert.equal((await after.app.request("/agents/decider/good")).status, 200);
  assert.equal((await after.app.request("/agents/decider/bad")).status, 404);
  assert.equal(after.boot.length, 1);
  assert.match(after.boot[0]!, /^jr2\.harness action=not-rebuilt path=\S*bad error=/);

  await admitted(after.app, "/agents/decider/bad", "fresh");
  await flush();
  const third = harnessOver(dir);
  assert.deepEqual(third.boot, [], "the new record replaced the unreadable one");
  assert.deepEqual((await history(third.app, "/agents/decider/bad")).messages, [{ role: "user", text: "fresh" }]);
});

test("a write the restart cut short is dropped, not fatal", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  await admitted(before.app, "/agents/decider/i1");
  await flush();
  const file = join(conversationDir(dir, "decider", "i1"), "record", "messages.jsonl");
  writeFileSync(file, `${JSON.stringify({ role: "user", text: "go" })}\n{"role":"assis`);
  const after = harnessOver(dir);
  assert.deepEqual((await history(after.app, "/agents/decider/i1")).messages, [{ role: "user", text: "go" }]);
});

test("a torn write is cut before the rebuilt record appends, so the boot after that reads it too", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  await admitted(before.app, "/agents/decider/i1", "one");
  await flush();
  // The process dies mid-line: the Submission is running, and its stream holds a torn write.
  const file = join(conversationDir(dir, "decider", "i1"), "record", "stream.jsonl");
  writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"message-app`);

  // Boot 1 rebuilds, and at once appends the restart's Settlement to that same stream.
  const after = harnessOver(dir);
  await admitted(after.app, "/agents/decider/i1", "two");
  await flush();
  // Boot 2 still reads the conversation — the tail went before the append, not into it.
  const third = harnessOver(dir);
  assert.deepEqual(third.boot, [], "nothing unreadable");
  assert.deepEqual(
    (await history(third.app, "/agents/decider/i1")).settlements.map((s) => s.error?.type),
    [SUBMISSION_HARNESS_RESTARTED, SUBMISSION_HARNESS_RESTARTED],
  );
});

test("the kept history view keeps each Settlement's report and its error's facts across a restart (ADR-0087)", async () => {
  const dir = scratch();
  const report = { at: "2026-12-14T10:00:00.000Z", memory: { peakBytes: 5, containerLimitBytes: 9 } };
  const before = harnessOver(dir, { report: { current: () => report } });
  // The Instance Harness keeps no report; this Harness is a Sandbox's.
  const path = "/agents/decider/i1";
  await admitted(before.app, path, "one");
  await flush();
  before.runs[0]!.resolve();
  await flush();
  const written = await history(before.app, path);
  assert.deepEqual(written.settlements[0]!.report, report);
  const after = harnessOver(dir, { boot: "boot-2" });
  assert.deepEqual((await history(after.app, path)).settlements[0]!.report, report);
});

test("a Settlement whose stream line the restart tore is settled again, so a re-attached wait reads one", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  const admission = await admitted(before.app, "/agents/decider/i1", "one");
  await flush();
  before.runs[0]!.resolve();
  await flush();
  // The process dies while it writes the Settlement's line: the line is torn, and the stream is
  // the only place a Settlement is recorded.
  const file = join(conversationDir(dir, "decider", "i1"), "record", "stream.jsonl");
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.slice(0, text.lastIndexOf("\n", text.length - 2) + 20));

  const after = harnessOver(dir);
  const settled = (await stream(after.app, "/agents/decider/i1", admission.offset)).filter(
    (e) => e.type === "submission-settled",
  );
  assert.deepEqual(
    settled.map((e) => [e.submissionId, e.outcome, e.error?.type]),
    [[admission.submissionId, "failed", SUBMISSION_HARNESS_RESTARTED]],
  );
  assert.deepEqual((await history(after.app, "/agents/decider/i1")).settlements.length, 1);
});

test("a record write that fails is the process's end, not a Settlement no wait hears", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root writes through a read-only mode");
  const dir = scratch();
  const faults: string[] = [];
  const harness = harnessOver(dir, {
    recordFault: (err, path) => {
      faults.push(path);
      throw err;
    },
  });
  await admitted(harness.app, "/agents/decider/i1");
  await flush();
  // The volume refuses the Settlement's line.
  const file = join(conversationDir(dir, "decider", "i1"), "record", "stream.jsonl");
  chmodSync(file, 0o444);
  harness.runs[0]!.resolve();
  await flush();
  assert.deepEqual(faults, [file]);
});

// ---- the live set ---------------------------------------------------------------------------------

test("PUT /agents frees every conversation the live set does not name — memory and directory", async () => {
  const dir = scratch();
  const harness = harnessOver(dir);
  for (const id of ["keep", "drop-1", "drop-2"]) await admitted(harness.app, `/agents/decider/${id}`);
  await flush();
  for (const run of harness.runs) run.resolve();
  await flush();

  const res = await statement(harness.app, { live: [{ agent: "decider", instanceId: "keep" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { freed: 2 });
  assert.equal((await harness.app.request("/agents/decider/keep")).status, 200);
  assert.equal((await harness.app.request("/agents/decider/drop-1")).status, 404);
  assert.deepEqual(readdirSync(join(dir, "decider")), ["keep"]);
  // Idempotent: the same statement again frees nothing more.
  assert.deepEqual(await (await statement(harness.app, { live: [{ agent: "decider", instanceId: "keep" }] })).json(), {
    freed: 0,
  });
  // And a freed conversation is gone across a restart too.
  assert.equal((await harnessOver(dir).app.request("/agents/decider/drop-1")).status, 404);
});

test("PUT /agents keeps a conversation whose Submission runs, and frees it on the next statement", async () => {
  const harness = harnessOver(scratch());
  await admitted(harness.app, "/agents/decider/busy");
  await flush();
  assert.deepEqual(await (await statement(harness.app, { live: [] })).json(), { freed: 0 });
  assert.equal((await harness.app.request("/agents/decider/busy")).status, 200);
  harness.runs[0]!.resolve();
  await flush();
  assert.deepEqual(await (await statement(harness.app, { live: [] })).json(), { freed: 1 });
  assert.equal((await harness.app.request("/agents/decider/busy")).status, 404);
});

test("PUT /agents frees the directory the boot could not read", async () => {
  const dir = scratch();
  const before = harnessOver(dir);
  await admitted(before.app, "/agents/decider/bad");
  await flush();
  writeFileSync(join(conversationDir(dir, "decider", "bad"), "conversation.json"), "[]\n");
  const after = harnessOver(dir);
  assert.deepEqual(await (await statement(after.app, { live: [] })).json(), { freed: 1 });
  assert.equal(existsSync(join(dir, "decider")), false, "an Agent with no conversation left has no directory");
});

test("a live set that cannot be read whole frees nothing: 400", async () => {
  const harness = harnessOver(scratch());
  await admitted(harness.app, "/agents/decider/i1");
  await flush();
  harness.runs[0]!.resolve();
  await flush();
  for (const body of [{}, { live: "all" }, { live: [{ agent: "decider" }] }]) {
    assert.equal((await statement(harness.app, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await harness.app.request("/agents/decider/i1")).status, 200);
});

// ---- the drain ------------------------------------------------------------------------------------

test("the drain: a new admission is 503, and the Submissions it holds settle before it resolves", async () => {
  const harness = harnessOver(scratch());
  const running = await admitted(harness.app, "/agents/decider/i1", "one");
  const queued = await admitted(harness.app, "/agents/decider/i1", "two");
  await flush();

  let drained = false;
  const drain = harness.drain().then(() => {
    drained = true;
  });
  const refused = await admit(harness.app, "/agents/decider/i2");
  assert.equal(refused.status, 503);
  assert.match(((await refused.json()) as { error: string }).error, /draining/);
  // The Orchestrator re-sends it; closing the socket sends that retry to the Service, not here.
  assert.equal(refused.headers.get("connection"), "close");
  // A 503 queued nothing: no conversation was created for it.
  assert.equal((await harness.app.request("/agents/decider/i2")).status, 404);
  // Reads still answer while it drains — the Orchestrator's `wait` reads its Settlement here.
  assert.equal((await harness.app.request("/agents/decider/i1?offset=0")).status, 200);

  harness.runs[0]!.resolve();
  await flush();
  await flush();
  assert.equal(drained, false, "the queued Submission was admitted, so the drain owes it its Turn");
  assert.equal(harness.runs[1]?.message, "two");
  harness.runs[1]!.resolve();
  await drain;
  assert.deepEqual(
    (await history(harness.app, "/agents/decider/i1")).settlements.map((s) => [s.submissionId, s.outcome]),
    [
      [running.submissionId, "completed"],
      [queued.submissionId, "completed"],
    ],
  );
});

test("the drain of an idle Harness resolves at once", async () => {
  await harnessOver(scratch()).drain();
});

test("the served Harness keeps node's request timeout, and spares only the body of a Handoff's PUT", async () => {
  const harness = harnessOver(undefined);
  const exits: number[] = [];
  const served = serveHarness(harness, {
    port: 0,
    hostname: "127.0.0.1",
    exit: (code) => exits.push(code),
    flushMs: 10,
  });
  await new Promise((resolve) => served.server.once("listening", resolve));
  const server = served.server as import("node:http").Server;
  assert.equal(server.requestTimeout, 300_000, "node's default");
  assert.ok(server.headersTimeout > 0, "the headers keep their timeout");
  assert.equal(server.listenerCount("clientError"), 1, "spareLands answers a request past its time");
  await served.stop();
});

/** A server whose requests past 300 ms are past node's time, with `spareLands` or as node is. */
async function sparedServer(t: import("node:test").TestContext, spare: boolean): Promise<number> {
  const server = createHttpServer(
    { requestTimeout: 400, headersTimeout: 300, connectionsCheckingInterval: 50, maxHeaderSize: 1024 },
    (req, res) => {
      req.resume();
      req.on("end", () => res.end("whole"));
    },
  );
  if (spare) spareLands(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return (server.address() as AddressInfo).port;
}

/** Write `parts` on one socket (a number is a wait in ms), and read what comes back until it closes. */
async function exchange(port: number, parts: Array<string | number>): Promise<string> {
  const socket = connect(port, "127.0.0.1");
  let got = "";
  socket.on("data", (c) => (got += c.toString("latin1")));
  socket.on("error", () => {});
  const closed = new Promise<void>((r) => socket.on("close", () => r()));
  for (const p of parts) {
    if (typeof p === "number") await new Promise((r) => setTimeout(r, p));
    else if (!socket.destroyed) socket.write(p);
  }
  await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);
  socket.destroy();
  return got.replace(/Date: [^\r]*\r\n/g, "");
}

test("spareLands spares only the body of PUT /handoffs/<id>, and answers every other fault as node does, byte for byte", async (t) => {
  const node = await sparedServer(t, false);
  const spared = await sparedServer(t, true);
  const late = (head: string): Array<string | number> => [
    `${head} HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc`,
    900,
    "defghij",
  ];
  const cases: Record<string, Array<string | number>> = {
    "a malformed request line": ["GARBAGE\r\n\r\n"],
    "headers past their size": [`GET / HTTP/1.1\r\nHost: x\r\nX: ${"a".repeat(4000)}\r\n\r\n`],
    "headers past their time": ["GET / HTTP/1.1\r\nHost: x\r\n", 900],
    "a POST body past its time": late("POST /exec/one"),
    "a chunk extension past its size": [
      `POST /x HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n1;${"e=".padEnd(20000, "a")}\r\na\r\n0\r\n\r\n`,
    ],
    // The mark goes when the PUT's answer is done: a later request of a kept-alive socket has the time.
    "a POST past its time after a PUT /handoffs on one socket": [
      "PUT /handoffs/one HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nab",
      100,
      ...late("POST /exec/one"),
    ],
    // Hono routes `/handoffs/../exec/one` as `/exec/one`.
    "a PUT whose path leaves /handoffs/": late("PUT /handoffs/../exec/one"),
    "a PUT whose id is not one": late("PUT /handoffs/%2e%2e"),
    "a bad request after a good one": ["GET / HTTP/1.1\r\nHost: x\r\n\r\nGET / HTTP/1.1\r\nBad Header\r\n\r\n"],
  };
  for (const [what, parts] of Object.entries(cases)) {
    const [plain, got] = await Promise.all([exchange(node, parts), exchange(spared, parts)]);
    assert.match(plain, /HTTP\/1\.1 4\d\d /, `${what}: node refuses it`);
    assert.equal(got, plain, what);
  }
  for (const head of ["PUT /handoffs/one", "PUT /handoffs/0b7c5e1a-4d2f?x=1"]) {
    assert.match(await exchange(node, late(head)), /^HTTP\/1\.1 408 /, `${head}: node ends it`);
    assert.match(await exchange(spared, late(head)), /^HTTP\/1\.1 200 [\s\S]*whole$/, `${head}: spared`);
  }
});

test("SIGTERM's stop: drains, closes the port, exits 0", async () => {
  const harness = harnessOver(undefined);
  const exits: number[] = [];
  const served = serveHarness(harness, {
    port: 0,
    hostname: "127.0.0.1",
    exit: (code) => exits.push(code),
    flushMs: 10,
  });
  await new Promise((resolve) => served.server.once("listening", resolve));
  await admitted(harness.app, "/agents/decider/i1");
  await flush();
  const stopped = served.stop();
  await flush();
  assert.deepEqual(exits, [], "not while a Submission runs");
  harness.runs[0]!.resolve();
  await stopped;
  assert.deepEqual(exits, [0]);
  assert.equal(served.server.listening, false);
});

test("over the wire, a drain closes the 503's socket and severs a parked long-poll once it is over", async () => {
  // Hours of long-poll must not hold the pod past its grace, and a kept-alive socket must not carry
  // the re-sent admission back here: both are claims about sockets, which `app.request` never opens.
  // The long-poll is much longer than the bound on stop() below, so a loaded host cannot make the
  // parked read answer by itself, or make a stop that is correct look like one that waited.
  const harness = harnessOver(undefined, { longPollMs: 60_000 });
  const exits: number[] = [];
  const served = serveHarness(harness, {
    port: 0,
    hostname: "127.0.0.1",
    exit: (code) => exits.push(code),
    flushMs: 10,
  });
  await new Promise((resolve) => served.server.once("listening", resolve));
  const { port } = served.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  await admitted(harness.app, "/agents/decider/idle");
  await flush();
  harness.runs[0]!.resolve();
  await flush();
  await admitted(harness.app, "/agents/decider/busy");
  await flush();
  // A `wait` parked on a conversation with nothing more to say.
  const end = (await stream(harness.app, "/agents/decider/idle")).length;
  const parked = fetch(`${base}/agents/decider/idle?offset=${end}&live=long-poll`).then(
    () => "answered",
    () => "severed",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  const stopped = served.stop();
  await flush();
  // An admission over a kept-alive socket: refused, and that socket is closed after the answer.
  const agent = new Agent({ keepAlive: true });
  const refused = await new Promise<{ status: number; closed: Promise<void> }>((resolve, reject) => {
    const req = request(
      `${base}/agents/decider/other`,
      { method: "POST", agent, headers: { "content-type": "application/json" } },
      (res) => {
        const closed = new Promise<void>((done) => res.socket.once("close", () => done()));
        res.resume();
        resolve({ status: res.statusCode ?? 0, closed });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ message: "go", definition: DECISIONER }));
  });
  assert.equal(refused.status, 503);
  await refused.closed;
  agent.destroy();

  // The drain ends with the Turn it owed; the parked read goes with the port, well inside the grace.
  const at = Date.now();
  harness.runs[1]!.resolve();
  await stopped;
  assert.ok(Date.now() - at < 15_000, "stop() did not wait out the long-poll");
  assert.equal(await parked, "severed");
  assert.deepEqual(exits, [0]);
});

// ---- the listen's fault (R16) ---------------------------------------------------------------------

test("a port another container took is ONE line naming the port and the cause, then exit 1", async () => {
  const squatter = createServer();
  await new Promise<void>((resolve) => squatter.listen(0, "127.0.0.1", resolve));
  const port = (squatter.address() as { port: number }).port;
  try {
    const lines: string[] = [];
    const exits: number[] = [];
    serveHarness(harnessOver(undefined), {
      port,
      hostname: "127.0.0.1",
      say: (line) => lines.push(line),
      exit: (code) => exits.push(code),
    });
    const deadline = Date.now() + 15_000;
    while (exits.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(exits, [1]);
    assert.deepEqual(lines, [
      `jr2.harness action=refuse port=${port} msg="port ${port} is taken inside this pod: another container listens on it \\u2014 ` +
        "the Harness's and the Custodian's ports are the pod's (ADR-0005)\"",
    ]);
  } finally {
    squatter.close();
  }
});

test("any other listen error is not dressed up as a taken port", () => {
  assert.equal(listenFault(Object.assign(new Error("denied"), { code: "EACCES" }), 80), undefined);
  assert.match(
    listenFault(Object.assign(new Error("in use"), { code: "EADDRINUSE" }), 8080) ?? "",
    /^port 8080 is taken/,
  );
});

test("GET /healthz answers 204, and still answers while the Harness drains (ADR-0063, ADR-0031)", async () => {
  const { app, drain } = harnessOver(undefined);
  assert.equal((await app.request("/healthz")).status, 204);
  const draining = drain();
  assert.equal((await app.request("/healthz")).status, 204, "a draining Harness is still the Harness");
  await draining;
});
