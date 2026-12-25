// The Orchestrator's exec client (`createExecPort`, ADR-0067) against the Harness's own exec routes —
// the real `harnessApp`, its `fetch` handed to the client, so the two halves of the wire meet with no
// socket: start, read to the end, a 404 as "unknown to this Harness", a 4xx as a jr2 defect.

import { test } from "node:test";
import assert from "node:assert/strict";
import { harnessApp } from "@jr2/harness/app";
import { Execs } from "@jr2/harness/exec";
import { testChildren } from "@jr2/harness/test-children";
import { ExecNotSent, ExecRefused } from "../../src/turns/exec-port.ts";
import { createExecPort } from "../../src/turns/harness-client.ts";

function wired(opts: { menuOnly?: boolean } = {}) {
  const app = harnessApp({
    runSubmissionFor: () => async () => {},
    execs: new Execs({ children: testChildren() }),
    longPollMs: 1_000,
    ...opts,
  });
  // `app.request` gives a Response, not a Promise, for a route that answers at once.
  const fetchImpl = (async (url: string, init?: RequestInit) => app.request(url, init)) as typeof fetch;
  return createExecPort({ baseUrl: "http://harness.invalid", fetch: fetchImpl });
}

test("start, then read by offset to the end: the stream and the output", async () => {
  const port = wired();
  const signal = new AbortController().signal;
  await port.start(
    "e1",
    { argv: [process.execPath, "-e", "console.log('one'); console.log('two')"], timeoutMs: 5_000, tail: 100 },
    signal,
  );
  // Started again: the same id runs nothing.
  await port.start("e1", { argv: ["false"], timeoutMs: 5_000, tail: 100 }, signal);
  let offset = 0;
  let stream = "";
  for (;;) {
    const read = await port.read("e1", offset, signal);
    assert.ok(read);
    stream += read.stream;
    offset = read.next;
    if (read.state === "settled") {
      assert.deepEqual(read.output, { outcome: "exited", code: 0, tail: "one\ntwo\n" });
      break;
    }
  }
  assert.equal(stream, "one\ntwo\n");
  await port.forget("e1");
  assert.equal(await port.read("e1", 0, signal), undefined, "a forgotten exec reads as unknown");
});

test("an exec the Harness does not know reads undefined; a refused request is ExecRefused, never retried", async () => {
  const port = wired();
  const signal = new AbortController().signal;
  assert.equal(await port.read("nope", undefined, signal), undefined);
  await assert.rejects(
    () => port.start("bad", { argv: ["true"], cwd: "relative", timeoutMs: 1_000, tail: 0 }, signal),
    ExecRefused,
  );
  // The Instance Harness answers 403 to each exec route.
  const refused = wired({ menuOnly: true });
  await assert.rejects(() => refused.start("x", { argv: ["true"], timeoutMs: 1_000, tail: 0 }, signal), ExecRefused);
});

test("a start is ExecNotSent only when it never reached the wire; a reset is not — it may have run", async () => {
  const failing = (cause: { code: string; syscall?: string }) =>
    createExecPort({
      baseUrl: "http://harness.invalid",
      fetch: (async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error(cause.code), cause) });
      }) as typeof fetch,
    });
  const signal = new AbortController().signal;
  const req = { argv: ["true"], timeoutMs: 1_000, tail: 0 };
  await assert.rejects(
    () => failing({ code: "ECONNREFUSED", syscall: "connect" }).start("a", req, signal),
    ExecNotSent,
  );
  await assert.rejects(
    () => failing({ code: "ECONNRESET", syscall: "read" }).start("b", req, signal),
    (err: unknown) => err instanceof Error && !(err instanceof ExecNotSent) && !(err instanceof ExecRefused),
  );
});
