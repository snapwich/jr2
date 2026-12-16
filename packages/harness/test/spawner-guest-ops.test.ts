// What the spawner client adds for the guest agent's connection (ADR-0061, ADR-0084), against a
// transport of the test whose frames the test writes: the memory-kill event (a frame with no id),
// the `max` of a `read` and its ETOOLARGE, `lstat`, and the time limit of a file op. Each frame
// is data of the Sandbox: a wrong one breaks the channel, and nothing throws out of the client.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FileOpError,
  Spawner,
  SpawnerGoneError,
  TOO_LARGE,
  type ChannelSink,
  type SpawnerTransport,
} from "../src/spawner.ts";
import { nodeError } from "../src/tool-ops.ts";

type Sent = { op: string; id?: string; path?: string; max?: number };

/** A transport whose channel the test drives: `sent` are the client's frames, `push` answers. */
function wire(opts: { maxRead?: number; fileOpMs?: number } = {}) {
  const sent: Sent[] = [];
  let sink: ChannelSink | undefined;
  let opened = 0;
  let killed = 0;
  const transport: SpawnerTransport = {
    ...(opts.maxRead !== undefined ? { maxRead: opts.maxRead } : {}),
    ...(opts.fileOpMs !== undefined ? { fileOpMs: opts.fileOpMs } : {}),
    restartWords: () => "a new channel is waited for",
    open(s) {
      sink = s;
      opened++;
      let ended = false;
      const end = (why: string) => {
        if (ended) return;
        ended = true;
        queueMicrotask(() => s.ended(why));
      };
      return {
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
  const events: Array<Record<string, unknown>> = [];
  const lines: string[] = [];
  const spawner = new Spawner({
    transport,
    log: (l) => lines.push(l),
    onEvent: (f) => {
      events.push(f);
      return f.limitBytes === "wrong" ? "a memory-kill event with no limit" : undefined;
    },
  });
  const push = (frame: unknown) => sink!.data(Buffer.from(`${JSON.stringify(frame)}\n`));
  const last = async (): Promise<Sent> => {
    for (let i = 0; i < 100 && sent.length === 0; i++) await sleep(1);
    return sent.at(-1)!;
  };
  return { spawner, sent, push, last, events, lines, opened: () => opened, killed: () => killed };
}

test("a read on a transport with maxRead sends that max; a read that names one sends its own", async () => {
  const w = wire({ maxRead: 100 });
  const read = w.spawner.read("/a");
  assert.deepEqual(await w.last(), { op: "read", id: "c1", path: "/a", max: 100 });
  w.push({ id: "c1", op: "ok", data: Buffer.from("hi").toString("base64") });
  assert.equal((await read).toString(), "hi");
  const own = w.spawner.read("/b", { max: 5 });
  assert.equal((await w.last()).max, 5);
  w.push({ id: "c2", op: "ok", data: "" });
  await own;
  w.spawner.close();
});

test("ETOOLARGE is a file op error in the Harness's words, which tell the model what to do", async () => {
  const w = wire({ maxRead: 48 * 1024 * 1024 });
  const read = w.spawner.read("/big.log");
  await w.last();
  w.push({ id: "c1", op: "error", code: "ETOOLARGE", message: "the Sandbox's own words, which the model never reads" });
  const err = await read.then(
    () => assert.fail("the read was answered"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof FileOpError);
  assert.equal(err.code, TOO_LARGE);
  assert.match(err.message, /^read \/big\.log: the file is larger than 48 MiB, the most that one read takes/);
  assert.match(err.message, /head -c, tail -c, or sed -n/);
  assert.doesNotMatch(err.message, /Sandbox's own words/);
  // The read tool's error is that text, not Node's words for an errno that does not exist.
  assert.equal(nodeError(err, "/big.log", "open").message, err.message);
  w.spawner.close();
});

test("a read answer longer than its max breaks the channel, and the call fails", async () => {
  const w = wire({ maxRead: 3 });
  const read = w.spawner.read("/a");
  await w.last();
  w.push({ id: "c1", op: "ok", data: Buffer.from("four").toString("base64") });
  await assert.rejects(
    read,
    (e: Error) => e instanceof SpawnerGoneError && /a read answer longer than its max/.test(e.message),
  );
  assert.equal(w.killed(), 1);
  w.spawner.close();
});

test("ETOOLARGE for a call that is no read with a max breaks the channel", async () => {
  const w = wire();
  const stat = w.spawner.stat("/a");
  await w.last();
  w.push({ id: "c1", op: "error", code: "ETOOLARGE", message: "x" });
  await assert.rejects(stat, /ETOOLARGE for no read with a max/);
  w.spawner.close();
});

test("lstat answers a link as a link, with its target, and a file with none", async () => {
  const w = wire();
  const link = w.spawner.lstat("/l");
  assert.deepEqual(await w.last(), { op: "lstat", id: "c1", path: "/l" });
  w.push({ id: "c1", op: "ok", kind: "link", size: 3, mtimeMs: 5, target: "../x" });
  assert.deepEqual(await link, { kind: "link", size: 3, mtimeMs: 5, target: "../x" });
  const file = w.spawner.lstat("/f");
  await sleep(1);
  w.push({ id: "c2", op: "ok", kind: "file", size: 9, mtimeMs: 1 });
  assert.deepEqual(await file, { kind: "file", size: 9, mtimeMs: 1 });
  w.spawner.close();
});

for (const [what, answer] of [
  ["a link with no target", { op: "ok", kind: "link", size: 1, mtimeMs: 1 }],
  ["a file with a target", { op: "ok", kind: "file", size: 1, mtimeMs: 1, target: "/x" }],
  ["a target longer than PATH_MAX", { op: "ok", kind: "link", size: 1, mtimeMs: 1, target: "x".repeat(4097) }],
  ["a kind it does not name", { op: "ok", kind: "socket", size: 1, mtimeMs: 1 }],
  ["no size", { op: "ok", kind: "file", mtimeMs: 1 }],
] as const) {
  test(`an lstat answer with ${what} breaks the channel`, async () => {
    const w = wire();
    const call = w.spawner.lstat("/x");
    await w.last();
    w.push({ id: "c1", ...answer });
    await assert.rejects(call, /an lstat answer with wrong fields/);
    w.spawner.close();
  });
}

test("a file op with no answer in its time fails with words that say so, and the connection ends", async () => {
  const w = wire({ fileOpMs: 50 });
  const spawn = w.spawner.spawn({ argv: ["sleep", "1"], env: {}, cwd: "/" });
  const read = w.spawner.read("/slow");
  const started = Date.now();
  await assert.rejects(
    read,
    (e: Error) =>
      e instanceof SpawnerGoneError &&
      e.message === "the guest agent did not answer the read of /slow in 0.05 s; the connection is ended (ADR-0084)",
  );
  assert.ok(Date.now() - started < 5_000);
  assert.equal(w.killed(), 1, "the connection is ended: the two sides no longer agree on which calls are open");
  // The spawn was open on that connection, so it fails too, with the reason.
  await assert.rejects(spawn.exited, /did not answer the read of \/slow/);
  assert.match(
    w.lines.join("\n"),
    /^jr2\.harness action=channel-ended reason=answer-timeout msg="the guest agent did not answer the read of \/slow in 0\.05 s: the connection is ended/m,
  );
  w.spawner.close();
});

test("a spawn has no time limit: a process runs as long as it runs", async () => {
  const w = wire({ fileOpMs: 20 });
  const spawn = w.spawner.spawn({ argv: ["sleep", "1"], env: {}, cwd: "/" });
  await w.last();
  w.push({ id: "c1", op: "started", pid: 42 });
  await sleep(100);
  assert.equal(w.killed(), 0);
  w.push({ id: "c1", op: "exit", code: 0, signal: null });
  assert.deepEqual(await spawn.exited, { code: 0, signal: null });
  w.spawner.close();
});

test("an answer in time clears the time limit", async () => {
  const w = wire({ fileOpMs: 50 });
  const stat = w.spawner.stat("/");
  await w.last();
  w.push({ id: "c1", op: "ok", kind: "directory", size: 1, mtimeMs: 1, realpath: "/" });
  await stat;
  await sleep(100);
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

test("a memory-kill event goes to the taker, and the open calls go on", async () => {
  const w = wire();
  const read = w.spawner.read("/a");
  await w.last();
  w.push({ op: "memory-kill", limitBytes: 10, peakBytes: 9 });
  w.push({ id: "c1", op: "ok", data: "" });
  await read;
  assert.deepEqual(w.events, [{ op: "memory-kill", limitBytes: 10, peakBytes: 9 }]);
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

test("a memory-peak event goes to the taker, between the frames of an open call, and the call goes on (ADR-0087)", async () => {
  const w = wire();
  const read = w.spawner.read("/a");
  await w.last();
  w.push({ op: "memory-peak", peakBytes: 9, limitBytes: 10 });
  w.push({ id: "c1", op: "ok", data: "" });
  await read;
  assert.deepEqual(w.events, [{ op: "memory-peak", peakBytes: 9, limitBytes: 10 }]);
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

test("a wrong memory-kill event breaks the channel", async () => {
  const w = wire();
  const read = w.spawner.read("/a");
  await w.last();
  w.push({ op: "memory-kill", limitBytes: "wrong" });
  await assert.rejects(read, /the guest agent sent a memory-kill event with no limit/);
  w.spawner.close();
});

test("an event on a channel with no taker breaks it, as any frame with no id does", async () => {
  const sent: string[] = [];
  let sink: ChannelSink | undefined;
  const spawner = new Spawner({
    log: () => {},
    transport: {
      restartWords: () => "",
      open(s) {
        sink = s;
        return {
          write: (t) => (sent.push(t), true),
          hold: () => {},
          kill: () => queueMicrotask(() => s.ended("killed")),
          end: () => queueMicrotask(() => s.ended("ended")),
        };
      },
    },
  });
  const read = spawner.read("/a");
  sink!.data(Buffer.from(`${JSON.stringify({ op: "memory-kill", limitBytes: 10, peakBytes: 9 })}\n`));
  await assert.rejects(read, /the guest agent sent a frame with no id/);
  spawner.close();
});

test("an event with an id is no event: a frame for no open call breaks the channel", async () => {
  const w = wire();
  const read = w.spawner.read("/a");
  await w.last();
  w.push({ id: "nobody", op: "memory-kill", limitBytes: 10, peakBytes: 9 });
  await assert.rejects(read, /a frame for no open call/);
  assert.deepEqual(w.events, []);
  w.spawner.close();
});
