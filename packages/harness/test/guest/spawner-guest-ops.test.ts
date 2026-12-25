// What the spawner client adds for the guest agent's connection (ADR-0061, ADR-0084), against a
// transport of the test whose frames the test writes: the events (frames that answer no call),
// the `max` of a `read` and its ETOOLARGE, `lstat`, and the time limit of a file op. Each frame
// is data of the Sandbox: a wrong one breaks the channel, and nothing throws out of the client.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { FileOpError, SpawnerGoneError, TOO_LARGE, type GuestEvent } from "../../src/guest/spawner.ts";
import { nodeError } from "../../src/tools/tool-ops.ts";
import { fromGuest, wire, type FromKind } from "../support/guest-wire.ts";

test("a read on a transport with maxRead sends that max; a read that names one sends its own", async () => {
  const w = wire({ maxRead: 100 });
  const read = w.spawner.read("/a");
  assert.deepEqual(await w.last(), { call: 1, kind: "read", body: { path: "/a", max: 100n } });
  w.push(1, "readResult", { data: Buffer.from("hi") });
  assert.equal((await read).toString(), "hi");
  const own = w.spawner.read("/b", { max: 5 });
  assert.equal((await w.last()).body.max, 5n);
  w.push(2, "readResult", { data: Buffer.alloc(0) });
  await own;
  w.spawner.close();
});

test("ETOOLARGE is a file op error in the Harness's words, which tell the model what to do", async () => {
  const w = wire({ maxRead: 48 * 1024 * 1024 });
  const read = w.spawner.read("/big.log");
  await w.last();
  w.push(1, "error", { code: "ETOOLARGE", message: "the Sandbox's own words, which the model never reads" });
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
  w.push(1, "readResult", { data: Buffer.from("four") });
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
  w.push(1, "error", { code: "ETOOLARGE", message: "x" });
  await assert.rejects(stat, /ETOOLARGE for no read with a max/);
  w.spawner.close();
});

test("lstat answers a link as a link, with its target, and a file with none", async () => {
  const w = wire();
  const link = w.spawner.lstat("/l");
  assert.deepEqual(await w.last(), { call: 1, kind: "lstat", body: { path: "/l" } });
  w.push(1, "lstatResult", { kind: 3, size: 3n, mtimeMs: 5n, target: "../x" });
  assert.deepEqual(await link, { kind: "link", size: 3, mtimeMs: 5, target: "../x" });
  const file = w.spawner.lstat("/f");
  await sleep(1);
  w.push(2, "lstatResult", { kind: 1, size: 9n, mtimeMs: 1n, target: "" });
  assert.deepEqual(await file, { kind: "file", size: 9, mtimeMs: 1 });
  w.spawner.close();
});

for (const [what, answer, words] of [
  [
    "a link with no target",
    { kind: 3, size: 1n, mtimeMs: 1n, target: "" },
    /an lstat answer with a target and no link/,
  ],
  [
    "a file with a target",
    { kind: 1, size: 1n, mtimeMs: 1n, target: "/x" },
    /an lstat answer with a target and no link/,
  ],
  // PATH_MAX, each byte as U+FFFD.
  [
    "a target longer than any link's",
    { kind: 3, size: 1n, mtimeMs: 1n, target: "x".repeat(12289) },
    /value: lstat_result\.target/,
  ],
  ["a kind it does not name", { kind: 9, size: 1n, mtimeMs: 1n, target: "" }, /enum: lstat_result\.kind/],
  ["no size", { kind: 1, mtimeMs: 1n, target: "" }, /absent: lstat_result\.size/],
] as const) {
  test(`an lstat answer with ${what} breaks the channel`, async () => {
    const w = wire();
    const call = w.spawner.lstat("/x");
    await w.last();
    w.push(1, "lstatResult", answer);
    await assert.rejects(call, words);
    w.spawner.close();
  });
}

for (const [ask, kind, body] of [
  ["read", "statResult", { kind: 1, size: 1n, mtimeMs: 1n, realpath: "/f" }],
  ["read", "done", {}],
  ["write", "readResult", { data: Buffer.from("x") }],
  ["stat", "lstatResult", { kind: 1, size: 1n, mtimeMs: 1n, target: "" }],
  ["unlink", "removeResult", { removed: 1 }],
  ["env", "exit", { end: { case: "code", value: 0 } }],
] as Array<["read" | "write" | "stat" | "unlink" | "env", FromKind, Record<string, unknown>]>) {
  test(`a ${kind} is no answer to a ${ask}: it breaks the channel`, async () => {
    const w = wire();
    const call = ask === "write" ? w.spawner.write("/f", "x") : ask === "env" ? w.spawner.env() : w.spawner[ask]("/f");
    w.push(1, kind, body);
    await assert.rejects(call, new RegExp(`the guest agent sent a ${kind} frame for a ${ask}`));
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
  w.push(1, "started", { pid: 42 });
  await sleep(100);
  assert.equal(w.killed(), 0);
  w.push(1, "exit", { end: { case: "code", value: 0 } });
  assert.deepEqual(await spawn.exited, { code: 0, signal: null });
  w.spawner.close();
});

test("an answer in time clears the time limit", async () => {
  const w = wire({ fileOpMs: 50 });
  const stat = w.spawner.stat("/");
  await w.last();
  w.push(1, "statResult", { kind: 2, size: 1n, mtimeMs: 1n, realpath: "/" });
  await stat;
  await sleep(100);
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

/** A MemoryKill of the guard; `more` are fields in the place of the good ones. */
const kill = (more: Record<string, unknown> = {}) => ({
  limitBytes: 10n,
  ageMs: 0n,
  dropped: 0,
  by: { case: "guard", value: { peakBytes: 9n, top: [] } },
  ...more,
});

/** A wire whose events are kept. */
function heard() {
  const events: GuestEvent[] = [];
  return { events, ...wire({ onEvent: (e) => void events.push(e) }) };
}

test("a memory kill goes to the taker, and the open calls go on", async () => {
  const w = heard();
  const read = w.spawner.read("/a");
  await w.last();
  w.push(0, "memoryKill", kill());
  w.push(1, "readResult", { data: Buffer.alloc(0) });
  await read;
  assert.equal(w.events.length, 1);
  const [event] = w.events;
  assert.ok(event?.kind === "memory-kill" && !event.topDropped);
  assert.equal(event.kill.limitBytes, 10n);
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

test("a memory peak goes to the taker, between the frames of an open call, and the call goes on (ADR-0087)", async () => {
  const w = heard();
  const read = w.spawner.read("/a");
  await w.last();
  w.push(0, "memoryPeak", { peakBytes: 9n, limitBytes: 10n });
  w.push(1, "readResult", { data: Buffer.alloc(0) });
  await read;
  const [event] = w.events;
  assert.ok(event?.kind === "memory-peak");
  assert.equal(event.peak?.peakBytes, 9n);
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

test("two wrong values keep the channel: one in the names of a kill, and one in a peak (ADR-0088)", () => {
  const w = heard();
  const top = [{ name: "x".repeat(65), bytes: 1n }];
  w.push(0, "memoryKill", kill({ by: { case: "guard", value: { peakBytes: 9n, top } } }));
  w.push(0, "memoryPeak", { peakBytes: 0n, limitBytes: 10n });
  assert.deepEqual(
    w.events.map((e) => (e.kind === "memory-kill" ? e.topDropped : e.peak)),
    [true, undefined],
  );
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

for (const [what, kind, body, words] of [
  ["a kill with a wrong limit", "memoryKill", kill({ limitBytes: 0n }), /value: memory_kill\.limit_bytes/],
  ["a kill with no limit", "memoryKill", kill({ limitBytes: undefined }), /absent: memory_kill\.limit_bytes/],
  [
    "a kill with a wrong limit and a wrong name",
    "memoryKill",
    kill({
      limitBytes: 0n,
      by: { case: "guard", value: { peakBytes: 9n, top: [{ name: "x".repeat(65), bytes: 1n }] } },
    }),
    /value: .*memory_kill\.limit_bytes/,
  ],
  [
    "a kill whose name has no size: a wrong shape",
    "memoryKill",
    kill({ by: { case: "guard", value: { peakBytes: 9n, top: [{ name: "x" }] } } }),
    /absent: memory_kill\.guard\.top\.bytes/,
  ],
  ["a peak with no limit: a wrong shape", "memoryPeak", { peakBytes: 5n }, /absent: memory_peak\.limit_bytes/],
] as Array<[string, FromKind, Record<string, unknown>, RegExp]>) {
  test(`${what} breaks the channel, and reaches no taker`, async () => {
    const w = heard();
    const read = w.spawner.read("/a");
    await w.last();
    w.push(0, kind, body);
    await assert.rejects(read, words);
    assert.deepEqual(w.events, []);
    w.spawner.close();
  });
}

test("a taker that throws stops nothing", async () => {
  const w = wire({
    onEvent: () => {
      throw new Error("boom");
    },
  });
  w.push(0, "memoryPeak", { peakBytes: 9n, limitBytes: 10n });
  assert.equal(w.killed(), 0);
  assert.match(w.lines.join("\n"), /action=listener-threw error=boom/);
  w.spawner.close();
});

test("an event on a channel with no taker breaks it", async () => {
  const w = wire();
  const read = w.spawner.read("/a");
  w.push(0, "memoryKill", kill());
  await assert.rejects(read, /the guest agent sent an event, which this Harness does not take/);
  w.spawner.close();
});

test("an event with the number of a call, and a second hello, break the channel", async () => {
  // The bytes of the event with the call 1 in the place of 0: `encode` does not write them.
  const event = fromGuest(0, "memoryPeak", { peakBytes: 9n, limitBytes: 10n });
  event[5] = 1;
  for (const [frame, words] of [
    [event, /refuses \(frame\)/],
    [fromGuest(0, "hello", { value: "v" }), /a second hello/],
  ] as const) {
    const w = heard();
    const read = w.spawner.read("/a");
    w.bytes(frame);
    await assert.rejects(read, words);
    assert.deepEqual(w.events, []);
    w.spawner.close();
  }
});
