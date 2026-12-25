// The order rule of one model answer's calls (`tool-barrier.ts`, ADR-0027): shared calls run at the
// same time, an exclusive call runs alone, and the line is first in, first out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { ToolBarrier, SHARED_LIMIT, type Access } from "../../src/engine/tool-barrier.ts";

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Calls in the model's order, each held open until the test ends it. */
function calls(barrier: ToolBarrier, accesses: Access[], signal?: AbortSignal) {
  const log: string[] = [];
  const running = new Set<number>();
  let most = 0;
  const ends = accesses.map(() => deferred());
  const done = accesses.map(async (access, i) => {
    await run(access, i).catch((error: Error) => void log.push(`${i} threw: ${error.message}`));
  });
  async function run(access: Access, i: number): Promise<void> {
    const place = barrier.join(access, signal);
    try {
      await place.started;
    } catch (error) {
      log.push(`${i} refused: ${(error as Error).message}`);
      return;
    }
    try {
      running.add(i);
      most = Math.max(most, running.size);
      log.push(`${i} start`);
      await ends[i]!.promise;
      log.push(`${i} end`);
    } finally {
      running.delete(i);
      place.leave();
    }
  }
  return {
    log,
    running,
    most: () => most,
    end: async (i: number) => {
      ends[i]!.resolve();
      await tick();
    },
    fail: async (i: number) => {
      ends[i]!.reject(new Error("boom"));
      await tick();
    },
    all: () => Promise.allSettled(done),
  };
}

test("[read, read, read]: the shared calls run at the same time", async () => {
  const c = calls(new ToolBarrier(), ["shared", "shared", "shared"]);
  await tick();
  assert.deepEqual([...c.running].sort(), [0, 1, 2]);
  for (const i of [2, 0, 1]) await c.end(i);
  await c.all();
  assert.equal(c.most(), 3);
});

test("[read, write, read]: the write waits for the read before it, and the read after it waits for the write", async () => {
  const c = calls(new ToolBarrier(), ["shared", "exclusive", "shared"]);
  await tick();
  assert.deepEqual([...c.running], [0]);
  await c.end(0);
  assert.deepEqual([...c.running], [1]);
  await c.end(1);
  assert.deepEqual([...c.running], [2]);
  await c.end(2);
  await c.all();
  assert.deepEqual(c.log, ["0 start", "0 end", "1 start", "1 end", "2 start", "2 end"]);
});

test("[bash, menu pick]: two exclusive calls never run at the same time", async () => {
  const c = calls(new ToolBarrier(), ["exclusive", "exclusive"]);
  await tick();
  assert.deepEqual([...c.running], [0]);
  await c.end(0);
  assert.deepEqual([...c.running], [1]);
  await c.end(1);
  await c.all();
  assert.equal(c.most(), 1);
  assert.deepEqual(c.log, ["0 start", "0 end", "1 start", "1 end"]);
});

test("the line is fair: a later read does not pass an earlier exclusive call that waits", async () => {
  // [read, bash, read]: the first read runs; the bash waits for it; the last read has a free slot
  // for a read, and waits all the same, behind the bash.
  const c = calls(new ToolBarrier(), ["shared", "exclusive", "shared"]);
  await tick();
  assert.deepEqual([...c.running], [0], "the read after the waiting bash does not start");
  await c.end(0);
  assert.deepEqual([...c.running], [1]);
  await c.end(1);
  assert.deepEqual([...c.running], [2]);
  await c.end(2);
  await c.all();
});

test("at most SHARED_LIMIT shared calls run at the same time; the next starts when one ends", async () => {
  const n = SHARED_LIMIT + 2;
  const c = calls(
    new ToolBarrier(),
    Array.from({ length: n }, () => "shared" as const),
  );
  await tick();
  assert.equal(c.running.size, SHARED_LIMIT);
  assert.equal(c.running.has(SHARED_LIMIT), false, "the calls past the limit wait, in order");
  await c.end(3);
  assert.equal(c.running.has(SHARED_LIMIT), true);
  assert.equal(c.running.has(SHARED_LIMIT + 1), false);
  for (let i = 0; i < n; i++) if (i !== 3) await c.end(i);
  await c.all();
  assert.equal(c.most(), SHARED_LIMIT);
});

test("a call that throws gives its place up: the call after it starts", async () => {
  const c = calls(new ToolBarrier(), ["exclusive", "shared"]);
  await tick();
  await c.fail(0);
  assert.deepEqual([...c.running], [1]);
  await c.end(1);
  await c.all();
});

test("an abort ends the wait of each call in the line: none of them starts, and the running call ends on its own", async () => {
  const abort = new AbortController();
  const c = calls(new ToolBarrier(), ["exclusive", "shared", "exclusive"], abort.signal);
  await tick();
  assert.deepEqual([...c.running], [0]);
  abort.abort();
  await tick();
  assert.deepEqual(c.log, ["0 start", "1 refused: Operation aborted", "2 refused: Operation aborted"]);
  await c.end(0);
  await c.all();
  assert.deepEqual(c.log.at(-1), "0 end");
});

test("an abort never starts a shared call that waited behind an exclusive call", async () => {
  const abort = new AbortController();
  const c = calls(new ToolBarrier(), ["shared", "exclusive", "shared"], abort.signal);
  await tick();
  assert.deepEqual([...c.running], [0]);
  abort.abort();
  await tick();
  assert.deepEqual(c.log, ["0 start", "1 refused: Operation aborted", "2 refused: Operation aborted"]);
  await c.end(0);
  await c.all();
});

test("a call that joins after the abort is refused at once", async () => {
  const abort = new AbortController();
  abort.abort();
  const place = new ToolBarrier().join("shared", abort.signal);
  await assert.rejects(place.started, /Operation aborted/);
  place.leave();
});

test("a place given up before it started lets the calls behind it start; a second leave does nothing", async () => {
  const barrier = new ToolBarrier();
  const first = barrier.join("exclusive");
  const second = barrier.join("exclusive");
  const third = barrier.join("shared");
  await first.started;
  second.leave();
  await assert.rejects(second.started);
  first.leave();
  first.leave();
  await third.started;
  third.leave();
});
