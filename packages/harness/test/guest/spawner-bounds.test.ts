// What a guest agent can make the spawner's client hold and do (ADR-0088). The guest agent chooses the size of each
// part of a stream and the kind that the start of a frame names, and Workspace code can take its place.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { setImmediate as tick } from "node:timers/promises";
import { runIn, type ChildPolicy } from "../../src/guest/children.ts";
import { claudeSpawner, MAX_UNREAD, type GuestClaudeProcess } from "../../src/claude-code/claude-process.ts";
import { Execs } from "../../src/guest/exec.ts";
import { decode } from "../../src/guest/guest-frame.ts";
import { FromGuestSchema } from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import { JOINED_BLOCK, JoinedBytes } from "../../src/lib/joined-bytes.ts";
import { JoinedText } from "../../src/lib/joined-text.ts";
import { SpawnerStdioTransport } from "../../src/mcp/mcp-stdio.ts";
import { OutputBound } from "../../src/tools/output-folder.ts";
import { STREAM_WINDOW } from "../../src/guest/spawner.ts";
import { guestStepIO, MAX_ERR } from "../../src/repo/step-io.ts";
import { bashOps } from "../../src/tools/tool-ops.ts";
import { bytesOf, sharedCases } from "../support/frame-cases.ts";
import { fromGuest, wire } from "../support/guest-wire.ts";
import { held, MIB } from "../support/held.ts";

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

test("a copy whose bytes come in parts of 1 byte, to a file that takes none, costs about its bytes", async () => {
  const w = wire();
  const size = STREAM_WINDOW / 4 + 64;
  const src = w.spawner.readStream("/r", "from", { max: size });
  const dst = w.spawner.writeStream("/r", "to");
  w.push(1, "readOpened", { size: BigInt(size), links: 1n });
  w.push(2, "writeOpened");
  await src.opened;
  const copied = pipeline(src.body, dst.body);
  const part = fromGuest(1, "part", { data: Buffer.from("a") });
  const before = held();
  for (let i = 0; i < size; i++) {
    w.bytes(part);
    await tick();
  }
  const cost = held() - before;
  // It was above 40 MiB: the queue of the write held each part.
  assert.ok(cost < 6, `${cost} MiB for a copy of 256 KiB`);
  w.push(1, "readEnd", { total: BigInt(size) });
  let [done, answered] = [0, 0];
  while (w.of("close").length === 0 || done < size) {
    for (const chunk of w.of("chunk").slice(answered)) {
      answered++;
      done += (chunk.body.data as Buffer).length;
      w.push(2, "wrote", { total: BigInt(done) });
    }
    await tick();
  }
  w.push(2, "writeEnd", { total: BigInt(size) });
  await copied;
  assert.equal(await dst.done, size);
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

const OUT = 256 * 1024;
/** What the Harness holds of `OUT` bytes of stdout that comes in parts of 1 byte, in MiB: `start` starts the program, and
 * `end` gives its answer after the exit. */
async function heldOfOutput<T>(start: (domain: ChildPolicy) => T): Promise<{ cost: number; started: T }> {
  const w = wire({
    reply: (f) =>
      f.kind === "spawn"
        ? fromGuest(f.call, "started", { pid: 7 })
        : f.kind === "stat"
          ? fromGuest(f.call, "statResult", { kind: 2, size: 1n, mtimeMs: 1n, realpath: "/" })
          : undefined,
  });
  const started = start({ env: {}, spawner: w.spawner });
  for (let i = 0; i < 1000 && w.of("spawn").length === 0; i++) await tick();
  const { call } = w.of("spawn")[0]!;
  await tick();
  const some = Buffer.concat(
    Array.from({ length: 4096 }, () => fromGuest(call, "output", { stream: 1, data: Buffer.from("a") })),
  );
  const before = held();
  let cost = 0;
  for (let sent = 0; sent < OUT; sent += 4096) {
    w.bytes(some);
    // The most, not the last: a file that takes the bytes also frees them.
    if (sent % (OUT / 8) === 0) cost = Math.max(cost, held() - before);
    await tick();
  }
  cost = Math.max(cost, held() - before);
  assert.equal(w.killed(), 0);
  w.push(call, "exit", { end: { case: "code", value: 0 } });
  return { cost, started };
}

test("a program's output that comes in parts of 1 byte costs about its bytes, whoever holds it", async () => {
  const run = await heldOfOutput((d) => runIn(d, ["git"], { cwd: "/", maxBuffer: 64 * MIB }));
  assert.equal((await run.started).stdout.length, OUT);
  const step = await heldOfOutput((d) => guestStepIO(d).run({ argv: ["git"], cwd: "/", env: {}, maxOut: 64 * MIB }));
  assert.equal((await step.started).out.length, OUT);
  // pi gives each piece to the stream of its file, which holds it until the disk takes it.
  const toPi: Buffer[] = [];
  const shell = await heldOfOutput((d) => bashOps(d).exec("yes", "/", { onData: (data) => void toPi.push(data) }));
  await shell.started;
  assert.equal(Buffer.concat(toPi).length, OUT);
  // One line that has no end yet.
  const mcp = await heldOfOutput(async (children) => {
    const server = new SpawnerStdioTransport({ name: "m", argv: ["m"], cwd: "/", children });
    await server.start();
    return server;
  });
  await mcp.started;
  // Each was about 30 MiB with a Buffer for each part.
  const costs = { runIn: run.cost, step: step.cost, shell: shell.cost, mcp: mcp.cost };
  assert.ok(Math.max(...Object.values(costs)) < 4, `MiB for 256 KiB: ${JSON.stringify(costs)}`);
});

/** A wire whose guest agent says that each process started, and `count` frames that each hold `data` of the first one. */
function started() {
  const w = wire({ reply: (f) => (f.kind === "spawn" ? fromGuest(f.call, "started", { pid: 7 }) : undefined) });
  const frames = (count: number, data: Buffer, stream = 1): Buffer => {
    const { call } = w.of("spawn")[0]!;
    return Buffer.concat(Array<Buffer>(count).fill(fromGuest(call, "output", { stream, data })));
  };
  return { w, frames, domain: { env: {}, spawner: w.spawner } as ChildPolicy };
}

test("the stream of an exec costs about its bytes, and each part of it costs its own size", async () => {
  const { w, frames, domain } = started();
  const execs = new Execs({ children: domain });
  execs.start("e", { argv: ["yes"], timeoutMs: 60_000, tail: 300_000 });
  await tick();
  await tick();
  const some = frames(4096, Buffer.from("a"));
  const before = held();
  for (let sent = 0; sent < MIB; sent += 4096) w.bytes(some);
  const cost = held() - before;
  // It was 32 MiB with a string for each part.
  assert.ok(cost < 6, `${cost} MiB for the first MiB`);
  // The stream is full now. Each part copied all of it: 0.4 ms for each, so 8 s for these.
  const at = performance.now();
  for (let i = 0; i < 5; i++) w.bytes(some);
  const ms = performance.now() - at;
  assert.ok(ms < 2000, `${ms} ms for 20480 parts of 1 byte`);
  w.bytes(frames(1, Buffer.from("the end")));
  const { call } = w.of("spawn")[0]!;
  w.push(call, "exit", { end: { case: "code", value: 0 } });
  await tick();
  const read = (await execs.read("e", { offset: 0 }))!;
  assert.equal(read.next, MIB + 5 * 4096 + 7);
  assert.equal(read.dropped, 5 * 4096 + 7);
  assert.equal(read.stream.length, MIB);
  assert.ok(read.stream.endsWith("aathe end"));
  assert.equal(read.output!.tail.length, 300_000);
  assert.ok(read.stream.endsWith(read.output!.tail));
  w.spawner.close();
});

test("joined text: it is the end of the text, whatever the sizes of its parts", () => {
  let seed = 7;
  const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
  for (const max of [0, 1, 1000, 40_000]) {
    const joined = new JoinedText(max);
    let all = "";
    for (let i = 0; i < 4000; i++) {
      const part = String.fromCharCode(97 + (i % 26)).repeat(random(50) === 0 ? random(30_000) : random(3));
      joined.push(part);
      all += part;
      if (i % 97 !== 0) continue;
      assert.equal(joined.end, all.length);
      assert.equal(joined.start, Math.max(0, all.length - max));
      for (const offset of [0, joined.start, joined.end - random(max + 1), joined.end, joined.end + 5]) {
        // Not `assert.equal`: the text of its failure is large.
        assert.ok(joined.from(offset) === all.slice(Math.max(offset, joined.start)), `${max}, ${i}, ${offset}`);
      }
    }
  }
});

test("the stderr of a step is held up to its bound", async () => {
  const { w, frames, domain } = started();
  const run = guestStepIO(domain).run({ argv: ["git"], cwd: "/", env: {}, maxOut: 1024 });
  await tick();
  const before = held();
  const some = frames(16, Buffer.alloc(64 * 1024, "e"), 2);
  for (let i = 0; i < 8; i++) w.bytes(some);
  const cost = held() - before;
  // The bytes of `some` are 1 MiB.
  assert.ok(cost < 3, `${cost} MiB of 8 MiB of stderr`);
  w.push(w.of("spawn")[0]!.call, "exit", { end: { case: "code", value: 1 } });
  const { err } = await run;
  assert.equal(err.length, MAX_ERR);
  w.spawner.close();
});

/** The `claude` of a guest harness whose stdout the test sends. */
async function claude() {
  const { w, frames, domain } = started();
  const signal = new AbortController().signal;
  const spawn = claudeSpawner(domain, () => {});
  const proc = spawn({ command: "claude", args: [], cwd: "/", env: {}, signal }) as GuestClaudeProcess;
  await tick();
  return { w, frames, proc };
}

test("a line of claude that comes in parts of 1 byte costs about its bytes, with a reader by lines", async () => {
  const { w, frames, proc } = await claude();
  const lines: string[] = [];
  // As the Agent SDK reads it.
  const reading = (async () => {
    for await (const line of createInterface({ input: proc.stdout })) lines.push(line);
  })();
  const some = frames(4096, Buffer.from(" "));
  const before = held();
  for (let sent = 0; sent < MIB; sent += 4096) {
    w.bytes(some);
    await tick();
  }
  const cost = held() - before;
  // It was 32 MiB.
  assert.ok(cost < 6, `${cost} MiB for a line of 1 MiB`);
  w.bytes(frames(1, Buffer.from('{"a":1}\n{"b":')));
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(
    lines.map((l) => l.trim()),
    ['{"a":1}'],
  );
  assert.equal(lines[0]!.length, MIB + 7);
  // What waits goes before the end of the stream.
  w.bytes(frames(1, Buffer.from("2}")));
  w.push(w.of("spawn")[0]!.call, "exit", { end: { case: "code", value: 0 } });
  await reading;
  assert.equal(lines[1], '{"b":2}');
  assert.equal(w.of("pause").length, w.of("resume").length);
  w.spawner.close();
});

test("a line of claude that comes 1 byte in each turn of the event loop reaches the reader in whole blocks", async () => {
  const { w, frames, proc } = await claude();
  let pieces = 0;
  proc.stdout.on("data", () => pieces++);
  const lines: string[] = [];
  createInterface({ input: proc.stdout }).on("line", (line) => lines.push(line));
  // A whole line comes at once. What comes after it is a part of the next line, and waits.
  w.bytes(frames(1, Buffer.from('{"a":1}\n')));
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(lines, ['{"a":1}']);
  pieces = 0;
  const one = frames(1, Buffer.from(" "));
  const size = 4 * JOINED_BLOCK;
  for (let sent = 0; sent < size; sent++) {
    w.bytes(one);
    // The reader asks again in each turn, so each byte that does not wait is a piece.
    await tick();
  }
  assert.ok(pieces <= size / JOINED_BLOCK, `${pieces} pieces for a line of ${size} bytes`);
  w.bytes(frames(1, Buffer.from("{}\n")));
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(lines.length, 2);
  assert.equal(lines[1]!.length, size + 2);
  w.spawner.close();
});

test("a reader of claude that waits gets each byte later, after one Pause and one Resume", async () => {
  const { w, frames, proc } = await claude();
  const line = Buffer.from(`${"x".repeat(99)}\n`);
  for (let i = 0; i < 100; i++) w.bytes(frames(100, line));
  assert.equal(w.of("pause").length, 1);
  assert.equal(w.of("resume").length, 0);
  let got = 0;
  proc.stdout.on("data", (b: Buffer) => (got += b.length));
  for (let i = 0; i < 1000 && got < 1e6; i++) await tick();
  assert.equal(got, 1e6);
  assert.equal(w.of("pause").length, 1);
  assert.equal(w.of("resume").length, 1);
  assert.equal(proc.fault, undefined);
  w.spawner.close();
});

test("a guest agent that sends on after a Pause ends claude at a bound, and the Harness holds nothing of it", async () => {
  const { w, frames, proc } = await claude();
  const line = Buffer.from(`${"x".repeat(64 * 1024 - 1)}\n`);
  const some = frames(16, line);
  const before = held();
  for (let sent = 0; sent < MAX_UNREAD; sent += MIB) w.bytes(some);
  assert.equal(proc.fault, undefined, "the bound itself is not above it");
  w.bytes(some);
  assert.match(proc.fault!, /sent more than 16 MiB of the stdout of claude after the Harness told it to stop/);
  for (let i = 0; i < 32; i++) w.bytes(some);
  assert.equal(w.of("pause").length, 1);
  for (let i = 0; i < 1000 && w.of("signal").length < 2; i++) await tick();
  assert.deepEqual(
    w.of("signal").map((f) => f.body.name),
    ["SIGTERM", "SIGKILL"],
  );
  const cost = held() - before;
  assert.ok(cost < 4, `${cost} MiB after the end`);
  w.push(w.of("spawn")[0]!.call, "exit", { end: { case: "signal", value: "SIGKILL" } });
  await proc.exited;
  w.spawner.close();
});

test("the end of a long output that comes in parts of 1 byte costs about its bytes, and is its last bytes", () => {
  const sent: Buffer[] = [];
  const bound = new OutputBound((data) => void sent.push(data), 3, 500_000);
  const before = held();
  for (let i = 0; i < MIB; i++) bound.data(Buffer.from([97 + (i % 26)]));
  const cost = held() - before;
  assert.ok(cost < 4, `${cost} MiB for the last 500,000 bytes`);
  bound.end();
  const [head, line, tail] = sent.map((b) => b.toString("latin1"));
  assert.equal(head, "abc");
  assert.match(line!, new RegExp(`^\n\\[jr2: ${MIB - 3 - 500_000} bytes of this output after its first 3 `));
  assert.equal(tail!.length, 500_000);
  assert.ok([...tail!].every((c, i) => c.charCodeAt(0) === 97 + ((MIB - 500_000 + i) % 26)));
});

test("a long output holds no more than its end while the call runs", () => {
  const bound = new OutputBound(() => {}, 3, 1000);
  const before = held();
  for (let i = 0; i < 128; i++) bound.data(Buffer.alloc(64 * 1024));
  const cost = held() - before;
  assert.ok(cost < 2, `${cost} MiB for the last 1000 bytes of 8 MiB`);
  bound.end();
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

test("joined bytes: a piece that a reader keeps does not keep the pool of node's small Buffers", () => {
  const before = held();
  const kept: Buffer[] = [];
  // The pool gives other bytes between the parts, as for the frames of a connection.
  const other = (): void => void Array.from({ length: 16 }, () => Buffer.allocUnsafe(Buffer.poolSize / 16));
  for (let i = 0; i < 500; i++) {
    const joined = new JoinedBytes();
    for (const part of [Buffer.from("small"), Buffer.allocUnsafe(16 * 1024)]) {
      joined.push(part);
      kept.push(joined.take()!);
      other();
    }
    joined.push(Buffer.from("a"));
    joined.push(Buffer.alloc(16 * 1024));
    kept.push(joined.takeAll());
    other();
  }
  const cost = held() - before;
  assert.ok(cost < 20, `${cost} MiB for ${kept.length} pieces with 16 MiB`);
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
