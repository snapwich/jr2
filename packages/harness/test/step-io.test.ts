// The seam of a step through the guest agent (step-io.ts, ADR-0075, ADR-0076), driven with a
// transport whose frames the test writes: each frame is the Sandbox's data. What the seam must hold
// when the guest agent fails: a write that fails ends the wait for its room, a step's program ends
// with the connection, and a remove of a large tree is a series of short calls.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChildPolicy } from "../src/children.ts";
import { Spawner, type ChannelSink, type SpawnerTransport } from "../src/spawner.ts";
import { guestStepIO, writeInto } from "../src/step-io.ts";

type Sent = Record<string, unknown> & { op: string; id?: string };

function wire(opts: { fileOpMs?: number } = {}) {
  const sent: Sent[] = [];
  let sink: ChannelSink | undefined;
  let killed = 0;
  const transport: SpawnerTransport = {
    backoff: false,
    localPids: false,
    ownFiles: false,
    ...(opts.fileOpMs !== undefined ? { fileOpMs: opts.fileOpMs } : {}),
    restartWords: () => "a new channel is waited for",
    open(s) {
      sink = s;
      let ended = false;
      const end = (why: string) => {
        if (ended) return;
        ended = true;
        queueMicrotask(() => s.ended(why));
      };
      return {
        pid: undefined,
        write: (text) => {
          if (ended) return false;
          sent.push(JSON.parse(text) as Sent);
          return true;
        },
        hold: () => {},
        kill: () => {
          killed++;
          end("killed");
        },
        end: () => end("ended"),
      };
    },
  };
  const spawner = new Spawner({ transport, log: () => {} });
  const push = (frame: unknown) => sink!.data(Buffer.from(`${JSON.stringify(frame)}\n`));
  const children = { env: { TMPDIR: "/tmp" }, spawner, confiner: "" } as ChildPolicy;
  return { spawner, children, sent, push, killed: () => killed };
}

/** Wait up to 5 s until `ok` holds. */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !ok(); i++) await sleep(10);
  assert.ok(ok(), "not within 5 s");
}

test("a write of a step whose guest agent fails it (ENOSPC) ends the wait for its room, with the error: a failed write emits no drain", async () => {
  const w = wire();
  const io = guestStepIO(w.children);
  const dst = io.openWrite("/work/.git/lfs/tmp/x");
  const id = w.sent[0]!.id!;
  w.push({ id, op: "opened" });
  // 64 KiB pieces, as a stream read gives them, past the window: the loop waits for room.
  const loop = (async () => {
    for (let i = 0; i < 64; i++) await writeInto(dst, Buffer.alloc(64 * 1024, 1));
    return "all written";
  })().then(
    (r) => r,
    (err: { code?: string }) => `threw ${err.code}`,
  );
  await until(() => w.sent.filter((f) => f.op === "chunk").length > 0);
  w.push({ id, op: "error", code: "ENOSPC", message: "no space left on device" });
  const r = await Promise.race([loop, sleep(3000).then(() => "HUNG")]);
  assert.equal(r, "threw ENOSPC");
});

test("a write of a step whose connection ends while it waits for room ends the wait", async () => {
  const w = wire({ fileOpMs: 100 });
  const io = guestStepIO(w.children);
  const dst = io.openWrite("/work/f");
  w.push({ id: w.sent[0]!.id!, op: "opened" });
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
  const w = wire();
  const io = guestStepIO(w.children);
  const run = io.run({ argv: ["git", "status"], cwd: "/work", env: { PATH: "/usr/bin" }, maxOut: 1024 });
  const spawn = w.sent.find((f) => f.op === "spawn")!;
  assert.equal(spawn.tied, true);
  w.push({ id: spawn.id, op: "started", pid: 7 });
  w.push({ id: spawn.id, op: "exit", code: 0, signal: null });
  assert.equal((await run).code, 0);
  // A spawn that is not a step's is not tied: an Agent's process runs on (ADR-0076).
  w.spawner.spawn({ argv: ["sleep", "1"], env: {}, cwd: "/" }, { onStdout: () => {}, onStderr: () => {} });
  assert.equal(w.sent.filter((f) => f.op === "spawn").at(-1)!.tied, undefined);
});
