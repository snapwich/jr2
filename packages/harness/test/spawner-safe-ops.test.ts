// The safe file ops of the spawner's contract (ADR-0076): a stream read and a stream write of one
// file, mkdir, rename and remove, each beneath a root that the call names. The first tests run the
// real serving side (`testChildren`: the confined spawner, or the guest agent with
// `JR2_TEST_GUEST=1`) on real files, hostile ones among them. The last tests drive the client with
// a transport whose frames the test writes: each frame is data of the Sandbox, and a frame that
// breaks the contract (bytes past the credit, past the max, a wrong count) ends the channel.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  existsSync,
  readlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FileOpError,
  Spawner,
  SpawnerGoneError,
  STREAM_PART,
  TOO_LARGE,
  type ChannelSink,
  type SpawnerTransport,
} from "../src/spawner.ts";
import { testChildren } from "./support/children.ts";

const children = testChildren();
const spawner = children.spawner;

function realTemp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

test("readFile and writeFile: a new file beneath a root, its bytes back, its size and its count of links", async () => {
  const root = realTemp("jr2-safe-");
  await spawner.mkdir(root, "a/b/c");
  await spawner.mkdir(root, "a/b/c");
  const data = Buffer.alloc(300_000, 7);
  assert.equal(await spawner.writeFile(root, "a/b/c/f.bin", data), data.length);
  assert.deepEqual(readFileSync(join(root, "a/b/c/f.bin")), data);
  const got = await spawner.readFile(root, "a/b/c/f.bin", { max: 1 << 20 });
  assert.deepEqual({ size: got.size, links: got.links }, { size: data.length, links: 1 });
  assert.deepEqual(got.data, data);
  await assert.rejects(spawner.writeFile(root, "a/b/c/f.bin", "again"), { code: "EEXIST" });
  await assert.rejects(spawner.readFile(root, "a/b/c/f.bin", { max: 10 }), (err: FileOpError) => {
    assert.equal(err.code, TOO_LARGE);
    assert.match(err.message, /larger than 10 bytes/);
    return true;
  });
});

test("a stream read gives credit as its reader reads: a reader that stops holds at most two windows", async () => {
  const root = realTemp("jr2-safe-");
  writeFileSync(join(root, "big"), Buffer.alloc(2 * 1024 * 1024, 1));
  const { opened, body } = spawner.readStream(root, "big", { max: 4 * 1024 * 1024, window: 128 * 1024 });
  assert.deepEqual(await opened, { size: 2 * 1024 * 1024, links: 1 });
  await sleep(200);
  // The reader has not read: what came is at most two windows (the body's high-water mark, and the
  // credit out), and far less than the file.
  assert.ok(body.readableLength <= 2 * 128 * 1024, `${body.readableLength} bytes wait`);
  let n = 0;
  for await (const part of body) n += (part as Buffer).length;
  assert.equal(n, 2 * 1024 * 1024);
});

test("a stream read refuses a link at any part, `..`, a FIFO, a device and a folder, in words, and never waits", async () => {
  const root = realTemp("jr2-safe-");
  const outside = realTemp("jr2-safe-out-");
  writeFileSync(join(outside, "secret"), "not for the Harness");
  mkdirSync(join(root, "real"));
  writeFileSync(join(root, "real", "f"), "ok");
  symlinkSync(outside, join(root, "out"));
  symlinkSync(join(outside, "secret"), join(root, "real", "last"));
  execFileSync("mkfifo", [join(root, "fifo")]);
  const refusal = async (r: string, path: string, code: string, words: RegExp) => {
    const at = Date.now();
    await assert.rejects(spawner.readFile(r, path, { max: 1024 }), (err: FileOpError) => {
      assert.equal(err.code, code, `${path}: ${err.message}`);
      assert.match(err.message, words);
      return true;
    });
    assert.ok(Date.now() - at < 5_000, `${path} waited`);
  };
  assert.equal((await spawner.readFile(root, "real/f", { max: 10 })).data.toString(), "ok");
  await refusal(root, "out/secret", "ELOOP", /a link is in the path/);
  await refusal(root, "real/last", "ELOOP", /a link is in the path/);
  await refusal(root, "real/../real/f", "EINVAL", /`\.\.`/);
  await refusal(root, join(root, "real/f"), "EINVAL", /is absolute/);
  await refusal(root, "fifo", "ENOTREG", /a FIFO, not a regular file/);
  await refusal(root, "real", "EISDIR", /a folder/);
  await refusal("/dev", "null", "ENOTREG", /a character device/);
  await refusal(join(root, "out"), "secret", "ELOOP", /a link is in the path/);
});

test("a stream write makes only a new file; a destroyed body cancels it, and its file is removed", async () => {
  const root = realTemp("jr2-safe-");
  const outside = realTemp("jr2-safe-out-");
  writeFileSync(join(outside, "target"), "kept");
  symlinkSync(join(outside, "target"), join(root, "link"));
  await assert.rejects(spawner.writeFile(root, "link", "x"), { code: "EEXIST" });
  assert.equal(readFileSync(join(outside, "target"), "utf8"), "kept");
  const { body, done } = spawner.writeStream(root, "half", { window: 64 * 1024 });
  body.write(Buffer.alloc(100_000, 2));
  await sleep(100);
  body.destroy();
  await assert.rejects(done, { code: "ECANCELED" });
  for (let i = 0; i < 100 && existsSync(join(root, "half")); i++) await sleep(20);
  assert.equal(existsSync(join(root, "half")), false);
  // A large write in a small window: each part waits for the counts.
  const big = Buffer.alloc(3 * 1024 * 1024 + 5, 9);
  const w = spawner.writeStream(root, "big", { window: 300 * 1024 });
  w.body.end(big);
  assert.equal(await w.done, big.length);
  assert.deepEqual(readFileSync(join(root, "big")), big);
});

test("a stream write of many small chunks waits on their number too: the serving side takes at most 64 that wait", async () => {
  // A Handoff's body comes in the chunks that the network gives, which can be a few bytes each: a
  // window of bytes alone sent past the 64 chunks of the contract, and the write was refused.
  const root = realTemp("jr2-safe-");
  const w = spawner.writeStream(root, "small", { window: 4 << 20 });
  const parts = Array.from({ length: 1000 }, (_, i) => Buffer.from([i % 251]));
  for (const p of parts) if (!w.body.write(p)) await new Promise((r) => w.body.once("drain", r));
  w.body.end();
  assert.equal(await w.done, parts.length);
  assert.deepEqual(readFileSync(join(root, "small")), Buffer.concat(parts));
});

test("rename and remove stay beneath the root and follow no link", async () => {
  const root = realTemp("jr2-safe-");
  const outside = realTemp("jr2-safe-out-");
  writeFileSync(join(outside, "keep"), "k");
  await spawner.mkdir(root, "a/b");
  await spawner.writeFile(root, "a/f", "f");
  await spawner.rename(root, "a/f", "a/b/g");
  assert.equal(readFileSync(join(root, "a/b/g"), "utf8"), "f");
  await spawner.writeFile(root, "a/h", "h");
  await assert.rejects(spawner.rename(root, "a/h", "a/b/g", { noReplace: true }), { code: "EEXIST" });
  symlinkSync(outside, join(root, "a", "out"));
  await spawner.rename(root, "a/out", "a/b/out");
  assert.equal(readlinkSync(join(root, "a/b/out")), outside);
  await assert.rejects(spawner.remove(root, "a/b/out/keep"), { code: "ELOOP" });
  await spawner.remove(root, "a");
  assert.equal(existsSync(join(root, "a")), false);
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "k");
  await assert.rejects(spawner.remove(root, "a"), { code: "ENOENT" });
  await assert.rejects(spawner.mkdir(root, "../x"), { code: "EINVAL" });
});

test("readdir with a max: a folder with more names fails with TOO_LARGE", async () => {
  const root = realTemp("jr2-safe-");
  for (const n of ["a", "b", "c"]) writeFileSync(join(root, n), "");
  assert.deepEqual(await spawner.readdir(root, { max: 3 }), ["a", "b", "c"]);
  await assert.rejects(spawner.readdir(root, { max: 2 }), (err: FileOpError) => {
    assert.equal(err.code, TOO_LARGE);
    assert.match(err.message, /more than 2 names/);
    return true;
  });
});

// ─── a serving side that breaks the contract ────────────────────────────────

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
  const lines: string[] = [];
  const spawner = new Spawner({ transport, log: (l) => lines.push(l) });
  const push = (frame: unknown) => sink!.data(Buffer.from(`${JSON.stringify(frame)}\n`));
  return { spawner, sent, push, lines, killed: () => killed };
}

const b64 = (n: number) => Buffer.alloc(n, 1).toString("base64");

test("a stream read: bytes past the credit, past the max, before opened, or an end with a wrong count end the channel", async () => {
  for (const [name, frames, words] of [
    [
      "past the credit",
      [
        { op: "opened", size: 10, links: 1 },
        { op: "data", data: b64(11) },
      ],
      /more bytes than the credit/,
    ],
    ["before opened", [{ op: "data", data: b64(1) }], /data frame out of order/],
    ["a size past max", [{ op: "opened", size: 101, links: 1 }], /opened frame out of order or with wrong fields/],
    [
      "a wrong end",
      [
        { op: "opened", size: 1, links: 1 },
        { op: "data", data: b64(1) },
        { op: "end", bytes: 2 },
      ],
      /end frame/,
    ],
    [
      "a second opened",
      [
        { op: "opened", size: 1, links: 1 },
        { op: "opened", size: 1, links: 1 },
      ],
      /opened frame/,
    ],
    [
      "a part too large",
      [
        { op: "opened", size: 1, links: 1 },
        { op: "data", data: b64(STREAM_PART + 1) },
      ],
      /wrong size/,
    ],
    [
      "no base64",
      [
        { op: "opened", size: 1, links: 1 },
        { op: "data", data: "@@" },
      ],
      /data frame/,
    ],
    ["links not a count", [{ op: "opened", size: 1, links: -1 }], /opened frame/],
    ["an exit frame", [{ op: "exit", code: 0, signal: null }], /exit frame for a stream read/],
  ] as const) {
    const w = wire();
    const { opened, body } = w.spawner.readStream("/r", "f", { max: 100, window: 10 });
    const id = w.sent[0]!.id!;
    for (const f of frames) w.push({ id, ...f });
    await assert.rejects(
      (async () => {
        await opened;
        for await (const _ of body) void _;
      })(),
      SpawnerGoneError,
      name,
    );
    assert.equal(w.killed(), 1, name);
    assert.match(w.lines.join("\n"), words, name);
  }
});

test("a stream read: credit goes as the reader reads, and never past the window outstanding", async () => {
  const w = wire();
  const { opened, body } = w.spawner.readStream("/r", "f", { max: 1000, window: 10 });
  const id = w.sent[0]!.id!;
  assert.deepEqual(w.sent[0], { op: "stream-read", id, root: "/r", path: "f", max: 1000, window: 10 });
  w.push({ id, op: "opened", size: 25, links: 2 });
  assert.deepEqual(await opened, { size: 25, links: 2 });
  w.push({ id, op: "data", data: b64(10) });
  const parts: Buffer[] = [];
  const reading = (async () => {
    for await (const part of body) parts.push(part as Buffer);
  })();
  await sleep(10);
  const credits = () => w.sent.filter((f) => f.op === "credit").map((f) => f.bytes as number);
  assert.deepEqual(credits(), [10]);
  w.push({ id, op: "data", data: b64(10) });
  await sleep(10);
  assert.deepEqual(credits(), [10, 10]);
  w.push({ id, op: "data", data: b64(5) });
  w.push({ id, op: "end", bytes: 25 });
  await reading;
  assert.equal(Buffer.concat(parts).length, 25);
  assert.equal(w.killed(), 0);
});

test("a stream read that is destroyed sends a cancel, and its ECANCELED is no failure; a refusal reaches opened", async () => {
  const w = wire();
  const { opened, body } = w.spawner.readStream("/r", "f", { max: 100, window: 10 });
  const id = w.sent[0]!.id!;
  w.push({ id, op: "opened", size: 50, links: 1 });
  await opened;
  body.destroy();
  assert.equal(w.sent.at(-1)!.op, "cancel");
  // Parts already on the way still count against the credit, and are dropped.
  w.push({ id, op: "data", data: b64(10) });
  w.push({ id, op: "error", code: "ECANCELED", message: "cancelled" });
  assert.equal(w.killed(), 0);
  const r = w.spawner.readStream("/r", "fifo", { max: 100 });
  w.push({ id: w.sent.at(-1)!.id, op: "error", code: "ENOTREG", message: "stream-read /r/fifo: it is a FIFO" });
  await assert.rejects(r.opened, { code: "ENOTREG", message: "stream-read /r/fifo: it is a FIFO" });
  const t = w.spawner.readStream("/r", "big", { max: 100 });
  w.push({ id: w.sent.at(-1)!.id, op: "error", code: TOO_LARGE, message: "anything" });
  await assert.rejects(
    t.opened,
    (err: FileOpError) => err.code === TOO_LARGE && /larger than 100 bytes/.test(err.message),
  );
});

test("a stream write: a count past what was sent, a count that does not grow, or an ok before the close ends the channel", async () => {
  for (const [name, answer, words] of [
    ["past sent", { op: "wrote", bytes: 11 }, /wrote frame/],
    ["no growth", { op: "wrote", bytes: 0 }, /wrote frame/],
    ["ok before close", { op: "ok", bytes: 10 }, /ok frame before the close/],
  ] as const) {
    const w = wire();
    const { body, done } = w.spawner.writeStream("/r", "f", { window: 100 });
    const id = w.sent[0]!.id!;
    w.push({ id, op: "opened" });
    body.write(Buffer.alloc(10));
    await sleep(5);
    w.push({ id, ...answer });
    await assert.rejects(done, SpawnerGoneError, name);
    assert.match(w.lines.join("\n"), words, name);
  }
});

test("a stream write sends only a window ahead of the counts it was answered", async () => {
  const w = wire();
  const { body, done } = w.spawner.writeStream("/r", "f", { window: 300 * 1024 });
  const id = w.sent[0]!.id!;
  w.push({ id, op: "opened" });
  body.end(Buffer.alloc(1024 * 1024));
  await sleep(20);
  const chunks = () =>
    w.sent.filter((f) => f.op === "chunk").map((f) => Buffer.from(f.data as string, "base64").length);
  // 256 KiB parts: the second would pass the window of 300 KiB.
  assert.deepEqual(chunks(), [256 * 1024]);
  w.push({ id, op: "wrote", bytes: 256 * 1024 });
  await sleep(20);
  assert.deepEqual(chunks(), [256 * 1024, 256 * 1024]);
  w.push({ id, op: "wrote", bytes: 512 * 1024 });
  await sleep(20);
  w.push({ id, op: "wrote", bytes: 768 * 1024 });
  await sleep(20);
  w.push({ id, op: "wrote", bytes: 1024 * 1024 });
  await sleep(20);
  assert.equal(w.sent.at(-1)!.op, "close");
  w.push({ id, op: "ok", bytes: 1024 * 1024 });
  assert.equal(await done, 1024 * 1024);
});

test("a readdir answer with more names than its max ends the channel", async () => {
  const w = wire();
  const names = w.spawner.readdir("/d", { max: 1 });
  assert.deepEqual(w.sent[0], { op: "readdir", id: w.sent[0]!.id, path: "/d", max: 1 });
  w.push({ id: w.sent[0]!.id, op: "ok", names: ["a", "b"] });
  await assert.rejects(names, SpawnerGoneError);
  assert.match(w.lines.join("\n"), /a readdir answer with wrong names/);
});

test("a stream that the guest agent does not serve in its time fails, and the connection ends", async () => {
  const w = wire({ fileOpMs: 50 });
  const { opened } = w.spawner.readStream("/r", "f", { max: 100, window: 10 });
  await assert.rejects(opened, /did not answer the stream-read of \/r\/f in 0\.05 s/);
  assert.equal(w.killed(), 1);
  // A reader that reads nothing has no credit out: no time runs then.
  const v = wire({ fileOpMs: 50 });
  const r = v.spawner.readStream("/r", "f", { max: 100, window: 10 });
  const id = v.sent[0]!.id!;
  v.push({ id, op: "opened", size: 20, links: 1 });
  v.push({ id, op: "data", data: b64(10) });
  await r.opened;
  await sleep(150);
  assert.equal(v.killed(), 0);
  r.body.destroy();
});
