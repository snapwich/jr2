// The safe file ops of the guest protocol (ADR-0076): a stream read and a stream write of one
// file, mkdir, rename and remove, each beneath a root that the call names. The first tests run the
// real serving side (`testChildren`: a real guest agent) on real files, hostile ones among them. The last tests drive the client with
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
import { FileOpError, SpawnerGoneError, STREAM_PART, TOO_LARGE } from "../../src/guest/spawner.ts";
import { testChildren } from "../support/children.ts";
import { wire, type FromKind } from "../support/guest-wire.ts";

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
  await refusal(root, join(root, "real/f"), "EINVAL", /must be relative/);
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

type Frame = [FromKind, Record<string, unknown>];
const bytes = (n: number) => ({ data: Buffer.alloc(n, 1) });

test("a stream read: bytes past the credit, past the max, before opened, or an end with a wrong count end the channel", async () => {
  const opened = (size: bigint): Frame => ["readOpened", { size, links: 1n }];
  const part = (n: number): Frame => ["part", { data: Buffer.alloc(n, 1) }];
  for (const [name, frames, words] of [
    ["past the credit", [opened(10n), part(11)], /more bytes than the credit/],
    ["before opened", [part(1)], /part frame before its readOpened/],
    ["a size past max", [opened(101n)], /readOpened frame with a size above the read's max/],
    ["a wrong end", [opened(1n), part(1), ["readEnd", { total: 2n }]], /readEnd frame/],
    ["an end before opened", [["readEnd", { total: 0n }]], /readEnd frame/],
    ["a second opened", [opened(1n), opened(1n)], /second readOpened frame/],
    ["a part too large", [opened(1n), part(STREAM_PART + 1)], /value: part\.data/],
    ["an empty part", [opened(1n), part(0)], /value: part\.data/],
    ["no count of links", [["readOpened", { size: 1n }]], /absent: read_opened\.links/],
    ["an exit frame", [["exit", { end: { case: "code", value: 0 } }]], /exit frame for a stream read/],
  ] as Array<[string, Frame[], RegExp]>) {
    const w = wire();
    const { opened, body } = w.spawner.readStream("/r", "f", { max: 100, window: 10 });
    const id = w.sent[0]!.call;
    for (const f of frames) w.push(id, ...f);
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
  const id = w.sent[0]!.call;
  assert.deepEqual(w.sent[0], {
    call: 1,
    kind: "streamRead",
    body: { root: "/r", path: "f", max: 1000n, window: 10 },
  });
  w.push(id, "readOpened", { size: 25n, links: 2n });
  assert.deepEqual(await opened, { size: 25, links: 2 });
  w.push(id, "part", bytes(10));
  const parts: Buffer[] = [];
  const reading = (async () => {
    for await (const part of body) parts.push(part as Buffer);
  })();
  await sleep(10);
  const credits = () => w.of("credit").map((f) => f.body.bytes);
  assert.deepEqual(credits(), [10]);
  w.push(id, "part", bytes(10));
  await sleep(10);
  assert.deepEqual(credits(), [10, 10]);
  w.push(id, "part", bytes(5));
  w.push(id, "readEnd", { total: 25n });
  await reading;
  assert.equal(Buffer.concat(parts).length, 25);
  assert.equal(w.killed(), 0);
});

test("a stream read that is destroyed sends a cancel, and its ECANCELED is no failure; a refusal reaches opened", async () => {
  const w = wire();
  const { opened, body } = w.spawner.readStream("/r", "f", { max: 100, window: 10 });
  const id = w.sent[0]!.call;
  w.push(id, "readOpened", { size: 50n, links: 1n });
  await opened;
  body.destroy();
  assert.equal(w.sent.at(-1)!.kind, "cancel");
  // Parts already on the way still count against the credit, and are dropped.
  w.push(id, "part", bytes(10));
  w.push(id, "error", { code: "ECANCELED", message: "cancelled" });
  assert.equal(w.killed(), 0);
  const r = w.spawner.readStream("/r", "fifo", { max: 100 });
  w.push(w.sent.at(-1)!.call, "error", { code: "ENOTREG", message: "stream-read /r/fifo: it is a FIFO" });
  await assert.rejects(r.opened, { code: "ENOTREG", message: "stream-read /r/fifo: it is a FIFO" });
  const t = w.spawner.readStream("/r", "big", { max: 100 });
  w.push(w.sent.at(-1)!.call, "error", { code: TOO_LARGE, message: "anything" });
  await assert.rejects(
    t.opened,
    (err: FileOpError) => err.code === TOO_LARGE && /larger than 100 bytes/.test(err.message),
  );
});

test("a stream write: a count past what was sent, a count that is no chunk's end, or an end before the close ends the channel", async () => {
  for (const [name, answer, words] of [
    ["past sent", ["wrote", { total: 11n }], /wrote frame/],
    ["a part of a chunk", ["wrote", { total: 9n }], /wrote frame/],
    ["no growth", ["wrote", { total: 0n }], /value: wrote\.total/],
    ["the end before close", ["writeEnd", { total: 10n }], /writeEnd frame out of order/],
    ["a second opened", ["writeOpened", {}], /second writeOpened frame/],
    ["a done", ["done", {}], /done frame for a stream write/],
  ] as Array<[string, Frame, RegExp]>) {
    const w = wire();
    const { body, done } = w.spawner.writeStream("/r", "f", { window: 100 });
    const id = w.sent[0]!.call;
    w.push(id, "writeOpened");
    body.write(Buffer.alloc(10));
    await sleep(5);
    w.push(id, ...answer);
    await assert.rejects(done, SpawnerGoneError, name);
    assert.match(w.lines.join("\n"), words, name);
  }
});

test("a stream write sends only a window ahead of the counts it was answered", async () => {
  const w = wire();
  const { body, done } = w.spawner.writeStream("/r", "f", { window: 300 * 1024 });
  const id = w.sent[0]!.call;
  w.push(id, "writeOpened");
  body.end(Buffer.alloc(1024 * 1024));
  await sleep(20);
  const chunks = () => w.of("chunk").map((f) => (f.body.data as Uint8Array).length);
  // 256 KiB parts: the second would pass the window of 300 KiB.
  assert.deepEqual(chunks(), [256 * 1024]);
  w.push(id, "wrote", { total: 256n * 1024n });
  await sleep(20);
  assert.deepEqual(chunks(), [256 * 1024, 256 * 1024]);
  w.push(id, "wrote", { total: 512n * 1024n });
  await sleep(20);
  w.push(id, "wrote", { total: 768n * 1024n });
  await sleep(20);
  w.push(id, "wrote", { total: 1024n * 1024n });
  await sleep(20);
  assert.equal(w.sent.at(-1)!.kind, "close");
  w.push(id, "writeEnd", { total: 1024n * 1024n });
  assert.equal(await done, 1024 * 1024);
});

test("a stream write: an end that comes while a chunk has no answer, or with a wrong count, ends the channel", async () => {
  for (const [acked, total] of [
    [false, 10n],
    [true, 11n],
  ] as const) {
    const w = wire();
    const { body, done } = w.spawner.writeStream("/r", "f", { window: 100 });
    w.push(1, "writeOpened");
    body.end(Buffer.alloc(10));
    for (let i = 0; i < 100 && w.of("chunk").length === 0; i++) await sleep(1);
    if (acked) w.push(1, "wrote", { total: 10n });
    for (let i = 0; i < 100 && w.of("close").length === 0; i++) await sleep(1);
    assert.equal(w.of("close").length, 1);
    w.push(1, "writeEnd", { total });
    await assert.rejects(done, SpawnerGoneError);
    assert.match(w.lines.join("\n"), /writeEnd frame out of order or with a wrong count/);
    w.spawner.close();
  }
});

test("a stream read with a window of 0 is refused: no credit could ever go", async () => {
  const w = wire();
  await assert.rejects(w.spawner.readStream("/r", "f", { max: 1, window: 0 }).opened, { code: "EINVAL" });
  assert.equal(w.sent.length, 0);
  w.spawner.close();
});

test("a readdir answer with more names than its max ends the channel", async () => {
  const w = wire();
  const names = w.spawner.readdir("/d", { max: 1 });
  assert.deepEqual(w.sent[0], { call: 1, kind: "readdir", body: { path: "/d", max: 1 } });
  w.push(1, "readdirResult", { names: ["a", "b"] });
  await assert.rejects(names, SpawnerGoneError);
  assert.match(w.lines.join("\n"), /a readdir answer with more names than its max/);
});

test("a stream that the guest agent does not serve in its time fails, and the connection ends", async () => {
  const w = wire({ fileOpMs: 50 });
  const { opened } = w.spawner.readStream("/r", "f", { max: 100, window: 10 });
  await assert.rejects(opened, /did not answer the stream-read of \/r\/f in 0\.05 s/);
  assert.equal(w.killed(), 1);
  // A reader that reads nothing has no credit out: no time runs then.
  const v = wire({ fileOpMs: 50 });
  const r = v.spawner.readStream("/r", "f", { max: 100, window: 10 });
  const id = v.sent[0]!.call;
  v.push(id, "readOpened", { size: 20n, links: 1n });
  v.push(id, "part", bytes(10));
  await r.opened;
  await sleep(150);
  assert.equal(v.killed(), 0);
  r.body.destroy();
});
