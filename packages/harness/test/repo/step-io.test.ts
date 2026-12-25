// The seam of a step through the guest agent (step-io.ts, ADR-0075, ADR-0076), driven with a
// transport whose frames the test writes: each frame is the Sandbox's data. What the seam must hold
// when the guest agent fails: a write that fails ends the wait for its room, a step's program ends
// with the connection, and a remove of a large tree is a series of short calls.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChildPolicy } from "../../src/guest/children.ts";
import { REMOVE_BATCH } from "../../src/guest/spawner.ts";
import { AtEnd, Removed } from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import { guestStepIO, writeInto } from "../../src/repo/step-io.ts";
import { wire } from "../support/guest-wire.ts";

/** A wire, and the domain whose spawner is on it. */
function domain(opts: { fileOpMs?: number } = {}) {
  const w = wire(opts);
  return { ...w, children: { env: { TMPDIR: "/tmp" }, spawner: w.spawner } as ChildPolicy };
}

/** Wait up to 5 s until `ok` holds. */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !ok(); i++) await sleep(10);
  assert.ok(ok(), "not within 5 s");
}

test("a write of a step whose guest agent fails it (ENOSPC) ends the wait for its room, with the error: a failed write emits no drain", async () => {
  const w = domain();
  const io = guestStepIO(w.children);
  const dst = io.openWrite("/work/.git/lfs/tmp/x");
  const id = w.sent[0]!.call;
  w.push(id, "writeOpened");
  // 64 KiB pieces, as a stream read gives them, past the window: the loop waits for room.
  const loop = (async () => {
    for (let i = 0; i < 64; i++) await writeInto(dst, Buffer.alloc(64 * 1024, 1));
    return "all written";
  })().then(
    (r) => r,
    (err: { code?: string }) => `threw ${err.code}`,
  );
  await until(() => w.of("chunk").length > 0);
  w.push(id, "error", { code: "ENOSPC", message: "no space left on device" });
  const r = await Promise.race([loop, sleep(3000).then(() => "HUNG")]);
  assert.equal(r, "threw ENOSPC");
});

test("a write of a step whose connection ends while it waits for room ends the wait", async () => {
  const w = domain({ fileOpMs: 100 });
  const io = guestStepIO(w.children);
  const dst = io.openWrite("/work/f");
  w.push(1, "writeOpened");
  const loop = (async () => {
    for (let i = 0; i < 64; i++) await writeInto(dst, Buffer.alloc(64 * 1024, 1));
  })().then(
    () => "all written",
    () => "threw",
  );
  // No `wrote` comes: the write's time ends the connection.
  const r = await Promise.race([loop, sleep(3000).then(() => "HUNG")]);
  assert.equal(r, "threw");
  assert.equal(w.killed(), 1);
});

test("each program of a step is tied: the guest agent ends it with the connection, before it dials again", async () => {
  const w = domain();
  const io = guestStepIO(w.children);
  const run = io.run({ argv: ["git", "status"], cwd: "/work", env: { PATH: "/usr/bin" }, maxOut: 1024 });
  const spawn = w.of("spawn")[0]!;
  assert.equal(spawn.body.atEnd, AtEnd.KILL);
  w.push(spawn.call, "started", { pid: 7 });
  w.push(spawn.call, "exit", { end: { case: "code", value: 0 } });
  assert.equal((await run).code, 0);
  // A spawn that is not a step's is not tied: an Agent's process runs on (ADR-0076).
  w.spawner.spawn({ argv: ["sleep", "1"], env: {}, cwd: "/" }, { onStdout: () => {}, onStderr: () => {} });
  assert.equal(w.of("spawn").at(-1)!.body.atEnd, AtEnd.RUN_ON);
});

test("a remove goes in calls of REMOVE_BATCH names, each with its own time: a large tree on a slow disk is no guest agent that does not answer", async () => {
  const w = domain({ fileOpMs: 100 });
  const io = guestStepIO(w.children);
  const done = io.remove("/work/app/coder");
  // Four calls, each answered after 60 ms: 240 ms in all, more than the time of one call.
  for (let round = 0; round < 4; round++) {
    await until(() => w.of("remove").length === round + 1);
    const call = w.of("remove").at(-1)!;
    assert.deepEqual(call.body, { root: "/work/app", path: "coder", max: REMOVE_BATCH });
    await sleep(60);
    w.push(call.call, "removeResult", { removed: round < 3 ? Removed.PART : Removed.ALL });
  }
  await done;
  assert.equal(w.killed(), 0);
});

test("a remove answer that does not say what is left ends the channel; a step that is stopped sends no next call", async () => {
  const w = domain();
  const r = w.spawner.remove("/r", "a");
  w.push(1, "removeResult", { removed: 0 });
  await assert.rejects(r);
  const v = domain();
  const stop = new AbortController();
  const io = guestStepIO(v.children, { signal: stop.signal });
  const rm = io.remove("/r/a");
  await until(() => v.sent.length === 1);
  stop.abort();
  v.push(1, "removeResult", { removed: Removed.PART });
  await assert.rejects(rm, { name: "AbortError" });
  assert.equal(v.of("remove").length, 1);
});
