// What a guest agent can make the spawner's client hold and do (ADR-0088). The guest agent chooses the size of each
// part of a stream and the kind that the start of a frame names, and Workspace code can take its place.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { decode } from "../src/guest-frame.ts";
import { FromGuestSchema } from "../src/guestpb/jr2/guest/v1/guest_pb.js";
import { JoinedBytes } from "../src/joined-bytes.ts";
import { STREAM_WINDOW } from "../src/spawner.ts";
import { bytesOf, sharedCases } from "./support/frame-cases.ts";
import { fromGuest, wire } from "./support/guest-wire.ts";

// A full collection, with no flag on the command line.
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const MIB = 1024 * 1024;
/** The MiB that the process holds in its heap and in buffers. */
function held(): number {
  gc();
  gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return (heapUsed + arrayBuffers) / MIB;
}

test("a window that comes in parts of 1 byte, and that no one reads, costs about its bytes", async () => {
  const w = wire();
  const { opened, body } = w.spawner.readStream("/r", "f", { max: 64 * MIB });
  w.push(1, "readOpened", { size: BigInt(STREAM_WINDOW), links: 1n });
  await opened;
  const some = Buffer.concat(Array.from({ length: 4096 }, () => fromGuest(1, "part", { data: Buffer.from("a") })));
  const before = held();
  for (let sent = 0; sent < STREAM_WINDOW; sent += 4096) {
    w.bytes(some);
    await tick();
  }
  const cost = held() - before;
  assert.equal(w.killed(), 0);
  const credit = w.of("credit").reduce((sum, f) => sum + (f.body.bytes as number), 0);
  assert.ok(credit <= STREAM_WINDOW, `${credit} bytes of credit while no one reads: two windows are the most`);
  // It was 114 MiB with a Buffer for each part.
  assert.ok(cost < 8, `${cost} MiB for a window of 1 MiB`);
  let got = 0;
  body.on("data", (b: Buffer) => (got += b.length));
  w.push(1, "readEnd", { total: BigInt(STREAM_WINDOW) });
  for (let i = 0; i < 2000 && !body.readableEnded; i++) await tick();
  assert.equal(got, STREAM_WINDOW);
  assert.ok(body.readableEnded);
  w.spawner.close();
});

test("a stream read gives the bytes of its parts in their order, whatever their sizes and however slow the reader", async () => {
  const sizes = [1, 2, 60_000, 3, 16_384, 16_383, 5, 1, 65_536, 7, 100, 9_000, 9_000, 9_000, 1];
  const data = Buffer.from(Array.from({ length: sizes.reduce((a, b) => a + b, 0) }, (_, i) => (i * 7) % 251));
  for (const slow of [false, true]) {
    const w = wire();
    const { opened, body } = w.spawner.readStream("/r", "f", { max: MIB, window: 100_000 });
    w.push(1, "readOpened", { size: BigInt(data.length), links: 1n });
    await opened;
    const got: Buffer[] = [];
    const reading = (async () => {
      for await (const part of body) {
        got.push(part as Buffer);
        if (slow) for (let i = 0; i < 5; i++) await tick();
      }
    })();
    let at = 0;
    for (const n of sizes) {
      const credit = () => w.of("credit").reduce((sum, f) => sum + (f.body.bytes as number), 100_000);
      for (let i = 0; i < 1000 && credit() < at + n; i++) await tick();
      w.push(1, "part", { data: data.subarray(at, at + n) });
      at += n;
    }
    w.push(1, "readEnd", { total: BigInt(at) });
    await reading;
    // Not `assert.deepEqual`: the text of its failure is large.
    assert.ok(Buffer.concat(got).equals(data), `slow: ${slow}`);
    assert.equal(w.killed(), 0);
    w.spawner.close();
  }
});

test("joined bytes: many small parts that are taken one at a time or all at once cost about their bytes", () => {
  const joined = new JoinedBytes();
  const all = new JoinedBytes();
  const before = held();
  for (let i = 0; i < 500_000; i++) {
    joined.push(Buffer.from([i & 0xff]));
    // What a reader takes at once is a piece of 1 byte, which `readFile` keeps.
    all.push(joined.take()!);
  }
  const cost = held() - before;
  assert.ok(cost < 4, `${cost} MiB for 500,000 bytes`);
  assert.equal(joined.size, 0);
  assert.equal(joined.take(), undefined);
  assert.equal(all.size, 500_000);
  const bytes = all.takeAll();
  assert.ok(bytes.every((b, i) => b === (i & 0xff)) && bytes.length === 500_000);
  assert.equal(all.size, 0);
});

test("a connection that ended holds no bytes of a frame that was not whole, though a caller holds its process", async () => {
  const w = wire();
  const process = w.spawner.spawn({ argv: ["x"], env: {}, cwd: "/" });
  const read = w.spawner.read("/f");
  const lost = assert.rejects(read);
  const before = held();
  w.bytes(fromGuest(2, "readResult", { data: Buffer.alloc(32 * MIB) }).subarray(0, 16 * MIB));
  assert.ok(held() - before > 16, "the frame is held while it comes");
  w.push(9, "done");
  w.spawner.close();
  await lost;
  await assert.rejects(process.exited);
  const after = held() - before;
  assert.ok(after < 4, `${after} MiB are held after the end`);
  // The caller still holds it here.
  assert.equal(typeof process.signal, "function");
});

test("a frame of a kind that its call cannot get is refused at its start, before its bytes are held", async () => {
  for (const [open, kind, body, words] of [
    ["spawn", "readResult", { data: Buffer.alloc(5 * MIB) }, "a readResult frame for a process"],
    ["read", "readdirResult", { names: ["a".repeat(200)] }, "a readdirResult frame for a read"],
    ["readdir", "readResult", { data: Buffer.alloc(5 * MIB) }, "a readResult frame for a readdir"],
  ] as const) {
    const w = wire();
    const { spawner } = w;
    const call =
      open === "spawn"
        ? spawner.spawn({ argv: ["x"], env: {}, cwd: "/" }).exited
        : open === "read"
          ? spawner.read("/f")
          : spawner.readdir("/d");
    const failed = assert.rejects(call, new RegExp(words));
    w.bytes(fromGuest(1, kind, body).subarray(0, 20));
    await failed;
    assert.equal(w.killed(), 1);
    spawner.close();
  }
});

test("the check of a large answer stops at its first wrong value", async () => {
  // Two names that are wrong, then many good ones, then a name with a wrong shape.
  const bytes = bytesOf(sharedCases().find((c) => c.name.startsWith("the same two names and then good names"))!);
  assert.equal(decode(FromGuestSchema, bytes).refusal?.class, "bytes");
  assert.equal(decode(FromGuestSchema, bytes, true).refusal?.class, "value");
  const w = wire();
  const failed = assert.rejects(w.spawner.readdir("/d"), /refuses \(value: readdir_result\.names\)/);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  w.bytes(Buffer.concat([length, bytes]));
  await failed;
  w.spawner.close();
});
