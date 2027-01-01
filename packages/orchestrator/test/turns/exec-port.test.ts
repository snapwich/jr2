// The Orchestrator's exec client (`createExecPort`, ADR-0067) against the Harness's own exec routes —
// the real `harnessApp`, its `fetch` handed to the client, so the two halves of the wire meet with no
// socket: start, read to the end, a 404 as "unknown to this Harness", a 4xx as a jr2 defect.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_EXEC_KEPT_CHARACTERS, MAX_EXEC_PROGRAMS } from "@jr2/agent-protocol/wire";
import { harnessApp } from "@jr2/harness/app";
import { Execs } from "@jr2/harness/exec";
import { ExecCalls } from "@jr2/harness/exec-calls";
import { testChildren } from "@jr2/harness/test-children";
import { ExecBusy, ExecMalformed, ExecNotSent, ExecRefused } from "../../src/turns/exec-port.ts";
import { followCall } from "../../src/effects/exec-drive.ts";
import { createExecPort } from "../../src/turns/harness-client.ts";

function wired(opts: { menuOnly?: boolean } = {}) {
  const app = harnessApp({
    runSubmissionFor: () => async () => {},
    execs: new Execs({ children: testChildren() }),
    calls: new ExecCalls({ children: testChildren(), workRoot: process.cwd() }),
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
    const read = await port.read("e1", offset, 100, signal);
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
  assert.equal(await port.read("e1", 0, 100, signal), undefined, "a forgotten exec reads as unknown");
});

test("a whole kept stream of the real Harness is inside the bound of the read, also as escapes", async () => {
  const port = wired();
  const signal = new AbortController().signal;
  const write = `process.stdout.write("\\0".repeat(${MAX_EXEC_KEPT_CHARACTERS + 10}))`;
  await port.start("e1", { argv: [process.execPath, "-e", write], timeoutMs: 20_000, tail: 100 }, signal);
  let read = await port.read("e1", 0, 100, signal);
  while (read?.state === "running") read = await port.read("e1", read.next, 100, signal);
  read = await port.read("e1", 0, 100, signal);
  assert.equal(read?.stream.length, MAX_EXEC_KEPT_CHARACTERS);
  assert.equal(read?.output?.tail, "\0".repeat(100));
});

test("a read of an exec holds no more than the exec can have, and takes no other shape", async () => {
  const MiB = 1 << 20;
  let bytes = 0;
  const endless = () =>
    new ReadableStream<Uint8Array>({
      pull: (c) => {
        const part = bytes === 0 ? Buffer.from('{"state":"running","stream":"') : new Uint8Array(MiB).fill(0x20);
        bytes += part.length;
        if (bytes > 40 * MiB) c.close();
        else c.enqueue(part);
      },
    });
  const answered = (answer: () => Response) =>
    createExecPort({
      baseUrl: "http://harness.invalid",
      fetch: (async () => answer()) as unknown as typeof fetch,
    }).read("e1", 0, 10, new AbortController().signal);
  await assert.rejects(() => answered(() => new Response(endless())), ExecMalformed);
  assert.ok(bytes < 10 * MiB, `${bytes} bytes were read`);
  const settled = { state: "settled", stream: "", next: 0 };
  for (const wrong of [
    { state: "running", stream: 7, next: 0 },
    { state: "running", stream: "", next: "0&x=1" },
    { state: "running", stream: "x".repeat(MiB + 1), next: 0 },
    { state: "over", stream: "", next: 0 },
    settled,
    { ...settled, output: { outcome: "exited", code: "0", tail: "" } },
    { ...settled, output: { outcome: "exited", code: 0, tail: "more than 10" } },
    { ...settled, output: { outcome: "killed", tail: "" } },
  ]) {
    await assert.rejects(
      () => answered(() => Response.json(wrong)),
      ExecMalformed,
      JSON.stringify(wrong).slice(0, 100),
    );
  }
});

test("an exec the Harness does not know reads undefined; a refused request is ExecRefused, never retried", async () => {
  const port = wired();
  const signal = new AbortController().signal;
  assert.equal(await port.read("nope", undefined, 100, signal), undefined);
  await assert.rejects(
    () => port.start("bad", { argv: ["true"], cwd: "relative", timeoutMs: 1_000, tail: 0 }, signal),
    ExecRefused,
  );
  // The Instance Harness answers 403 to each exec route.
  const refused = wired({ menuOnly: true });
  await assert.rejects(() => refused.start("x", { argv: ["true"], timeoutMs: 1_000, tail: 0 }, signal), ExecRefused);
});

test("the call of a command: a head and its stdin go, its stream and its answer come back, and the end forgets it", async () => {
  const port = wired();
  const signal = new AbortController().signal;
  const call = {
    call: "program" as const,
    argv: [process.execPath, "-e", "process.stdin.pipe(process.stdout); console.error('é')"],
    stdin: true as const,
    timeoutMs: 5_000,
    maxOutput: 100,
  };
  await port.startCall("e1", 1, call, Buffer.from([0, 255]), signal);
  await port.startCall("e1", 1, { ...call, argv: ["false"] }, Buffer.from([]), signal);
  let answer = await port.readCall("e1", 1, 200, signal);
  while ((answer?.head as { state: string }).state === "running") answer = await port.readCall("e1", 1, 200, signal);
  assert.deepEqual(answer?.head, {
    state: "settled",
    answer: { call: "program", outcome: "exited", code: 0, stdout: 2, stderr: 3, cut: false },
  });
  assert.deepEqual([...answer!.bytes], [0, 255, 0xc3, 0xa9, 10]);
  const end = await port.streamCall("e1", 1, undefined, signal);
  assert.deepEqual([end?.stream, end?.ended], ["", true], "with no offset it starts at the end");
  const whole = await port.streamCall("e1", 1, 0, signal);
  assert.ok(whole?.stream.includes("é\n"));
  await port.endCalls("e1");
  assert.equal(await port.readCall("e1", 1, 200, signal), undefined);
  assert.equal(await port.streamCall("e1", 1, 0, signal), undefined);

  await assert.rejects(() => port.startCall("bad", 1, { ...call, argv: [] }, Buffer.from([]), signal), ExecRefused);
  await assert.rejects(() => wired({ menuOnly: true }).endCalls("e1"), ExecRefused);
});

test("a program that writes more than the Harness holds for the Orchestrator: the feed says how much is lost (ADR-0067)", async () => {
  const port = wired();
  const signal = new AbortController().signal;
  const written = 3 << 20;
  const argv = [process.execPath, "-e", `process.stdout.write("a".repeat(${written}))`];
  const call = { call: "program" as const, argv, timeoutMs: 20_000, maxOutput: 10 };
  await port.startCall("e2", 1, call, Buffer.from([]), signal);
  while (((await port.readCall("e2", 1, 20, signal))!.head as { state: string }).state === "running");
  const feed: { text: string; dropped?: number }[] = [];
  await followCall(port, "e2", 1, 0, 20, signal, (marker) => void feed.push(marker));
  const [first, ...rest] = feed;
  assert.ok(first!.dropped! > 0);
  assert.equal(first!.dropped! + feed.reduce((sum, { text }) => sum + text.length, 0), written);
  assert.ok(rest.every(({ dropped }) => dropped === undefined));
  await port.endCalls("e2");
});

test("a Harness that started again between the stream and the answer of a program lost it: the stream says that it knew it", async () => {
  const [before, after] = [wired(), wired()];
  const signal = new AbortController().signal;
  const call = {
    call: "program" as const,
    argv: [process.execPath, "-e", "console.log('all of it')"],
    timeoutMs: 20_000,
    maxOutput: 100,
  };
  await before.startCall("e3", 1, call, Buffer.from([]), signal);
  // The program ended, so the first read of its stream is the last one.
  while (((await before.readCall("e3", 1, 100, signal))!.head as { state: string }).state === "running");
  const restarted = { streamCall: before.streamCall, readCall: after.readCall };
  const feed: string[] = [];
  const mark = ({ text }: { text: string }) => void feed.push(text);
  assert.equal(await followCall(restarted, "e3", 1, 0, 100, signal, mark), "lost");
  assert.deepEqual(feed, ["all of it\n"]);
  // With no stream (`tail: 0`), only the answer can say that the Harness knows it.
  assert.equal(await followCall(restarted, "e3", 1, 0, 100, signal, undefined), "never-known");
  await before.endCalls("e3");
});

test("a program above the bound of one Effect is ExecBusy: nothing started, and the same call can start later", async () => {
  const port = wired();
  const signal = new AbortController().signal;
  const call = {
    call: "program" as const,
    argv: [process.execPath, "-e", "setInterval(() => {}, 1e3)"],
    timeoutMs: 60_000,
    maxOutput: 100,
  };
  for (let n = 1; n <= MAX_EXEC_PROGRAMS; n++) await port.startCall("e1", n, call, Buffer.from([]), signal);
  const above = MAX_EXEC_PROGRAMS + 1;
  try {
    await assert.rejects(() => port.startCall("e1", above, call, Buffer.from([]), signal), ExecBusy);
    assert.equal(await port.readCall("e1", above, 200, signal), undefined, "the Harness holds no such call");
    // Another refusal is a jr2 defect, and it is not busy.
    await assert.rejects(
      () => port.startCall("e1", above, { ...call, argv: [] }, Buffer.from([]), signal),
      (err: unknown) => err instanceof ExecRefused && !(err instanceof ExecBusy),
    );
  } finally {
    await port.endCalls("e1");
  }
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
