// The spawner's client (ADR-0076, ADR-0084): a real guest agent, and fake channels that break the
// contract. The claims: the domain's processes see and signal each other across calls; a frame that
// breaks the contract ends that channel and never the Harness; after a channel ends, the next call
// gets a new one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runIn } from "../src/children.ts";
import { execInDomain } from "../src/shell.ts";
import { AtEnd, IfThere } from "../src/guestpb/jr2/guest/v1/guest_pb.js";
import { EXIT_AFTER_KILL_MS, MAX_READDIR, SpawnerGoneError, SpawnLostError } from "../src/spawner.ts";
import { workingToolsFor } from "../src/working-tools.ts";
import { testChildren } from "./support/children.ts";
import { fromGuest, wire } from "./support/guest-wire.ts";

const children = testChildren();

async function bash(command: string, cwd = children.env.TMPDIR!): Promise<string> {
  const tool = workingToolsFor({ instructions: "test", model: "anthropic/claude-x" }, cwd, { children }).find(
    (t) => t.name === "bash",
  );
  assert.ok(tool);
  const first = (await tool.execute("call-1", { command })).content[0];
  assert.ok(first && first.type === "text");
  return first.text;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a later bash call finds a server that an earlier call started, reads its environ and cwd, and ends it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-spawner-server-"));
  const pidFile = join(dir, "server.pid");
  const started = await bash(
    `cd ${dir}; SERVER_MARK=here nohup sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; echo started`,
  );
  assert.equal(started, "started\n");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(alive(pid), "the server runs after its call returned");
  const seen = await bash(
    `p=$(cat ${pidFile}); tr '\\0' '\\n' < /proc/$p/environ | grep '^SERVER_MARK='; readlink /proc/$p/cwd; kill $p && echo killed`,
  );
  assert.equal(seen, `SERVER_MARK=here\n${dir}\nkilled\n`);
  for (let i = 0; i < 500 && alive(pid); i++) await sleep(20);
  assert.ok(!alive(pid), "the later call ended it");
});

/** Bytes with their length before them: a frame whose message the test writes itself. */
function framed(hex: string, length?: number): Buffer {
  const message = Buffer.from(hex.replaceAll(" ", ""), "hex");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(length ?? message.length);
  return Buffer.concat([head, message]);
}

for (const [name, reply, words] of [
  ["a length of 0", () => framed(""), /length/],
  ["a length above the bound", () => framed("", 64 * 1024 * 1024 + 1), /length/],
  ["a message that is not of the protocol", () => Buffer.from("\0\0\0\x10this is no frame"), /refuses \(frame\)/],
  ["a number that no call has", (n) => fromGuest(n + 7, "done"), /a frame for no open call/],
  ["the number 0 on an answer", () => framed("0800 2200"), /refuses \(frame\)/],
  // Two members of the `oneof`: a decoder takes the last one.
  ["started and exit in one frame", (n) => framed(`08 0${n} 2a020802 3a020800`), /refuses \(frame\)/],
  ["a field that the definition does not name", (n) => framed(`08 0${n} 2a0408023801`), /refuses \(unknown: started\)/],
  [
    "output before its process started",
    (n) => fromGuest(n, "output", { stream: 1, data: Buffer.from("hi") }),
    /output before its process started/,
  ],
  ["a started frame with no pid", (n) => fromGuest(n, "started"), /refuses \(absent: started\.pid\)/],
  ["a started frame with the pid 1", (n) => fromGuest(n, "started", { pid: 1 }), /refuses \(value: started\.pid\)/],
  [
    "an error frame with a wrong code",
    (n) => fromGuest(n, "error", { code: "<b>", message: "x" }),
    /refuses \(value: error\.code\)/,
  ],
] as Array<[string, (call: number) => Buffer, RegExp]>) {
  test(`the Harness survives ${name}: the open call fails, the channel ends, and the next call gets a new one`, async () => {
    const w = wire({ reply: (f) => reply(f.call) });
    const call = w.spawner.spawn({ argv: ["echo"], env: {}, cwd: "/" });
    await assert.rejects(
      call.exited,
      (err: Error) =>
        err instanceof SpawnerGoneError && /the guest agent sent/.test(err.message) && words.test(err.message),
    );
    // A new call opens a new channel, which breaks again: still no throw out of the Harness.
    await assert.rejects(w.spawner.stat("/"), SpawnerGoneError);
    for (let i = 0; i < 1000 && w.opened() < 2; i++) await sleep(10);
    assert.ok(w.opened() >= 2, `a new channel was opened (${w.opened()})`);
    w.spawner.close();
  });
}

test("a frame that never ends answers nothing, and a close fails its call", async () => {
  // The start of an answer of 4 MiB, and no more of it.
  const half = fromGuest(2, "readResult", { data: Buffer.alloc(4 << 20) }).subarray(0, 100_000);
  const w = wire({ reply: (f) => (f.kind === "read" ? half : undefined) });
  const call = w.spawner.spawn({ argv: ["echo"], env: {}, cwd: "/" });
  const read = w.spawner.read("/x");
  await sleep(200);
  w.spawner.close();
  await assert.rejects(read, SpawnerGoneError);
  await assert.rejects(call.exited, SpawnerGoneError);
});

test("a frame of a call that is not open ends the channel at its start: the client does not wait for its 60 MiB", async () => {
  const w = wire();
  const read = w.spawner.read("/x");
  // `call` 7, and then a ReadResult that reaches the end.
  const message = fromGuest(7, "readResult", { data: Buffer.alloc(60 * 1024 * 1024) }).subarray(0, 20);
  w.bytes(message);
  await assert.rejects(read, /a frame for no open call/);
  assert.equal(w.killed(), 1);
  w.spawner.close();
});

test("a stat answer that is not an absolute real path breaks the contract", async () => {
  const w = wire({
    reply: (f) => fromGuest(f.call, "statResult", { kind: 1, size: 1n, mtimeMs: 1n, realpath: "relative" }),
  });
  await assert.rejects(w.spawner.stat("/x"), /the guest agent sent a frame .*stat_result\.realpath/);
  w.spawner.close();
});

for (const [what, names] of [
  ["a name with a slash", ["ok", "../../run/jr2"]],
  ["the name ..", [".."]],
  ["an empty name", [""]],
  ["a name with a NUL", ["a\0b"]],
  ["a name longer than 255 bytes", ["n".repeat(256)]],
] as const) {
  test(`a readdir answer with ${what} breaks the contract`, async () => {
    const w = wire({ reply: (f) => fromGuest(f.call, "readdirResult", { names }) });
    await assert.rejects(w.spawner.readdir("/x"), /the guest agent sent a frame .*\(value: readdir_result\.names\)/);
    w.spawner.close();
  });
}

test("an answer of the right shape is taken", async () => {
  const w = wire({ reply: (f) => fromGuest(f.call, "readResult", { data: Buffer.from("hello") }) });
  assert.equal((await w.spawner.read("/x")).toString(), "hello");
  w.spawner.close();
});

/** `n` bytes of a known pattern. */
function big(n: number): Buffer {
  const bytes = Buffer.alloc(n);
  for (let i = 0; i < n; i++) bytes[i] = (i * 7) & 0xff;
  return bytes;
}

test("a read answer of 16 MiB is checked and taken", async () => {
  const bytes = big(16 * 1024 * 1024);
  const w = wire({ reply: (f) => fromGuest(f.call, "readResult", { data: bytes }) });
  const got = await w.spawner.read("/x");
  assert.equal(got.length, bytes.length);
  assert.ok(got.equals(bytes));
  w.spawner.close();
});

test("8 MiB of output comes to its handler, in frames of 64 KiB, and one frame above that breaks the contract", async () => {
  const bytes = big(8 * 1024 * 1024);
  const part = 64 * 1024;
  const outputs: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += part) {
    outputs.push(fromGuest(1, "output", { stream: 1, data: bytes.subarray(at, at + part) }));
  }
  const w = wire({
    reply: () =>
      Buffer.concat([
        fromGuest(1, "started", { pid: 42 }),
        ...outputs,
        fromGuest(1, "exit", { end: { case: "code", value: 0 } }),
      ]),
  });
  const parts: Buffer[] = [];
  const call = w.spawner.spawn({ argv: ["cat"], env: {}, cwd: "/" }, { onStdout: (b) => parts.push(b) });
  assert.deepEqual(await call.exited, { code: 0, signal: null });
  assert.ok(Buffer.concat(parts).equals(bytes));
  w.spawner.close();
  const v = wire({
    reply: () =>
      Buffer.concat([fromGuest(1, "started", { pid: 42 }), fromGuest(1, "output", { stream: 1, data: big(part + 1) })]),
  });
  await assert.rejects(v.spawner.spawn({ argv: ["cat"], env: {}, cwd: "/" }).exited, /\(value: output\.data\)/);
  v.spawner.close();
});

/** The start of a Part with `size` bytes: `encode` takes no frame above the bound of its kind. */
function largePart(call: number, size: number): Buffer {
  const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 0x80, ...varint(Math.floor(n / 128))]);
  const data = [0x0a, ...varint(size)];
  const message = [0x08, call, (14 << 3) | 2, ...varint(data.length + size), ...data];
  return framed(Buffer.from([...message, ...new Array<number>(8).fill(0)]).toString("hex"), message.length + size);
}

test("a part of 8 MiB breaks the contract by its size, and the Harness goes on", async () => {
  // The bound of a frame that is no file is 4 MiB: the client turns it away at its start.
  const w = wire({
    reply: (f) =>
      f.kind === "streamRead"
        ? Buffer.concat([fromGuest(f.call, "readOpened", { size: 1n, links: 1n }), largePart(f.call, 8 * 1024 * 1024)])
        : undefined,
  });
  await assert.rejects(
    w.spawner.readFile("/w", "x", { max: 64 * 1024 * 1024 }),
    /the guest agent sent a frame .*\(length: part\)/,
  );
  w.spawner.close();
});

test("a process with a stdin gets each byte, in pieces of at most 1 MiB, and then its end", async () => {
  const bytes = big(2 * 1024 * 1024 + 5);
  const w = wire();
  const call = w.spawner.spawn({ argv: ["cat"], env: {}, cwd: "/", stdin: true });
  call.write(bytes);
  call.end();
  const parts = w.of("stdin").map((f) => f.body.data as Uint8Array);
  assert.deepEqual(
    parts.map((p) => p.length),
    [1024 * 1024, 1024 * 1024, 5],
  );
  assert.ok(Buffer.concat(parts).equals(bytes));
  assert.equal(w.sent.at(-1)!.kind, "stdinEnd");
  w.spawner.close();
});

test("a request says each word: what becomes of the group, the oom value, and what a rename does with a name that is there", async () => {
  const w = wire();
  const base = { argv: ["x"], env: { A: "1" }, cwd: "/" };
  void w.spawner.spawn(base);
  void w.spawner.spawn({ ...base, tied: true, oomScoreAdj: 0, guestHarness: true });
  void w.spawner.rename("/r", "a", "b").catch(() => {});
  void w.spawner.rename("/r", "a", "b", { noReplace: true }).catch(() => {});
  void w.spawner.readdir("/d").catch(() => {});
  void w.spawner.writeStream("/r", "f");
  const [plain, tied, replace, keep, names, file] = w.sent.map((f) => f.body);
  const oom = (b: typeof plain) => (b!.oom as { case: string; value: unknown }).case;
  assert.deepEqual(
    [plain!.atEnd, oom(plain), plain!.guestHarness, plain!.stdin],
    [AtEnd.RUN_ON, "oomInherit", false, false],
  );
  assert.deepEqual([tied!.atEnd, tied!.oom, tied!.guestHarness], [AtEnd.KILL, { case: "oomScoreAdj", value: 0 }, true]);
  assert.deepEqual([replace!.ifThere, keep!.ifThere], [IfThere.REPLACE, IfThere.FAIL]);
  assert.equal(names!.max, MAX_READDIR);
  assert.equal(file!.mode, 0o666);
  assert.deepEqual(
    w.sent.map((f) => f.call),
    [1, 2, 3, 4, 5, 6],
  );
  w.spawner.close();
});

test("a read never asks for more than one frame holds, and the error names the size that it asked for", async () => {
  const w = wire({ reply: (f) => fromGuest(f.call, "error", { code: "ETOOLARGE", message: "x" }) });
  await assert.rejects(w.spawner.read("/x", { max: 1 << 30 }), /larger than 63 MiB/);
  assert.equal(w.sent[0]!.body.max, BigInt(63 * 1024 * 1024));
  w.spawner.close();
});

test("a request that no frame holds fails alone: nothing is sent, and the channel goes on", async () => {
  const w = wire({ reply: (f) => fromGuest(f.call, "done") });
  const large = Buffer.alloc(64 * 1024 * 1024);
  await assert.rejects(w.spawner.write("/big", large), { code: "EFBIG" });
  const words = large.toString("latin1");
  await assert.rejects(w.spawner.spawn({ argv: ["x", words], env: {}, cwd: "/" }).exited, { code: "E2BIG" });
  assert.equal(w.sent.length, 0);
  await w.spawner.write("/small", "x");
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

test("a request with a wrong value fails alone, in words for its caller, and nothing is sent", async () => {
  const w = wire();
  const { spawner } = w;
  const spawnOf = (argv: string[], env = {}, cwd = "/") => spawner.spawn({ argv, env, cwd }).exited;
  await assert.rejects(spawner.read("/a\0b"), { code: "EINVAL", message: /^open .*must be absolute, with no NUL$/ });
  await assert.rejects(spawner.stat("a"), { code: "EINVAL", message: "stat a: a path must be absolute, with no NUL" });
  await assert.rejects(spawner.rename("/r", "a", "../b"), { code: "EINVAL", message: /^rename .*must be relative/ });
  await assert.rejects(spawner.write("/big", Buffer.alloc(63 * 1024 * 1024 + 1)), { code: "EFBIG" });
  // An argument above the limit is Linux's own E2BIG, as one that only Linux refuses.
  await assert.rejects(spawnOf(["bash", "-c", "x".repeat(1024 * 1024 + 1)]), { code: "E2BIG" });
  await assert.rejects(spawnOf(["x"], { A: "x".repeat(1024 * 1024 + 1) }), { code: "E2BIG" });
  await assert.rejects(spawnOf(["a\0b"]), { code: "EINVAL" });
  await assert.rejects(spawnOf(["x"], { "": "" }), { code: "EINVAL" });
  await assert.rejects(spawnOf(["x"], {}, "not/absolute"), { code: "EINVAL" });
  assert.equal(w.sent.length, 0);
  assert.equal(w.killed(), 0);
  spawner.close();
});

test("a request that the client refuses says what is wrong: a length, a root, or the form of a value", async () => {
  const { spawner, sent } = wire();
  const long = `/${"a".repeat(70_000)}`;
  for (const op of [spawner.read(long), spawner.stat(long), spawner.write(long, "x"), spawner.unlink(long)]) {
    await assert.rejects(op, { code: "ENAMETOOLONG", message: /: file name too long$/ });
  }
  await assert.rejects(spawner.mkdir("/r", "a".repeat(4097)), { code: "EINVAL", message: /at most 4096 bytes$/ });
  for (const root of ["relative", "/a/../b", `/${"a".repeat(4096)}`]) {
    await assert.rejects(spawner.mkdir(root, "a"), {
      code: "EINVAL",
      message: /: the root must be an absolute, clean/,
    });
  }
  await assert.rejects(spawner.readStream("r", "a", { max: 1 }).opened, { code: "EINVAL", message: /: the root must/ });
  // E2BIG is for a length alone.
  const code = (env: Record<string, string>) =>
    spawner.spawn({ argv: ["x"], env, cwd: "/" }).exited.then(
      () => undefined,
      (err: { code: string }) => err.code,
    );
  assert.equal(await code({ "A=B": "1" }), "EINVAL");
  assert.equal(await code({ A: "x".repeat(1024 * 1024 + 1) }), "E2BIG");
  assert.equal(await code({ ["A".repeat(1024 * 1024 + 1)]: "x" }), "E2BIG");
  assert.equal(await code({ A: "x".repeat(1024 * 1024 + 1), "B=": "1" }), "EINVAL");
  assert.equal(sent.length, 0);
  spawner.close();
});

test("a process whose request the client refused sends no later frame, and one sends nothing for a stdin that it has not", async () => {
  const w = wire({ reply: (f) => (f.kind === "spawn" ? fromGuest(f.call, "started", { pid: 100 }) : undefined) });
  const all = (p: ReturnType<typeof w.spawner.spawn>) => {
    p.write("x");
    p.end();
    p.pause();
    p.resume();
    p.signal("SIGKILL");
  };
  for (const refused of [{ argv: ["a\0b"] }, { argv: ["cat"], oomScoreAdj: 5000 }]) {
    const p = w.spawner.spawn({ env: {}, cwd: "/", stdin: true, ...refused });
    await assert.rejects(p.started, { code: "EINVAL" });
    all(p);
  }
  assert.equal(w.sent.length, 0);
  // The guest agent ends a process that gets a stdin which it does not have, or bytes after the end of its stdin.
  const none = w.spawner.spawn({ argv: ["x"], env: {}, cwd: "/" });
  await none.started;
  all(none);
  assert.deepEqual(
    w.sent.map((f) => f.kind),
    ["spawn", "pause", "resume", "signal"],
  );
  w.sent.length = 0;
  const ended = w.spawner.spawn({ argv: ["x"], env: {}, cwd: "/", stdin: true });
  await ended.started;
  ended.end();
  ended.write("late");
  ended.end();
  assert.deepEqual(
    w.sent.map((f) => f.kind),
    ["spawn", "stdinEnd"],
  );
  w.spawner.close();
});

test("a command that the client refuses fails alone: a tied process of the same connection runs on", async () => {
  const own = testChildren();
  const other = own.spawner.spawn({ argv: ["sleep", "30"], env: { PATH: process.env.PATH! }, cwd: "/", tied: true });
  const pid = await other.started;
  const refused = await runIn(own, ["cat", "a\0b"], { cwd: "/", input: "hello", timeoutMs: 5_000 });
  assert.match(String(refused.error), /EINVAL/);
  // The abort comes before the shell starts, so its kill goes at once.
  const stop = new AbortController();
  const ran = execInDomain(own, "echo a\0b", "/", { onData: () => {}, signal: stop.signal });
  stop.abort();
  await assert.rejects(ran, /aborted/);
  // The connection still serves, and the guest agent killed nothing.
  assert.equal((await own.spawner.stat("/")).kind, "directory");
  assert.ok(alive(pid));
  other.signal("SIGKILL");
  assert.equal((await other.exited).signal, "SIGKILL");
  own.spawner.close();
});

test("Error in the place of a started process's exit fails the call, and the channel goes on", async () => {
  const w = wire();
  const call = w.spawner.spawn({ argv: ["sleep"], env: {}, cwd: "/" });
  w.push(1, "started", { pid: 42 });
  w.push(1, "error", { code: "EINVAL", message: "x" });
  assert.equal(await call.started, 42);
  await assert.rejects(
    call.exited,
    (e: Error) => e instanceof SpawnerGoneError && /with EINVAL in the place/.test(e.message),
  );
  assert.equal(w.killed(), 0);
  w.spawner.close();
});

test("an exit that the guest agent could not read is no success", async () => {
  const w = wire();
  const call = w.spawner.spawn({ argv: ["x"], env: {}, cwd: "/" });
  w.push(1, "started", { pid: 42 });
  w.push(1, "exit", { end: { case: "unknown", value: {} } });
  assert.deepEqual(await call.exited, { code: null, signal: null });
  w.spawner.close();
});

test("the frames of a killed process whose exit did not come are dropped, in their order, until its exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const wrong of [false, true]) {
    const w = wire();
    let out = 0;
    const call = w.spawner.spawn({ argv: ["x"], env: {}, cwd: "/" }, { onStdout: () => out++ });
    w.push(1, "started", { pid: 42 });
    call.signal("SIGKILL");
    t.mock.timers.tick(EXIT_AFTER_KILL_MS);
    await assert.rejects(call.exited, SpawnLostError);
    w.push(1, "output", { stream: 1, data: Buffer.from("late") });
    if (wrong) w.push(1, "started", { pid: 42 });
    else w.push(1, "exit", { end: { case: "code", value: 0 } });
    assert.equal(out, 0);
    assert.equal(w.killed(), wrong ? 1 : 0);
    if (!wrong) {
      // The call has ended: one more frame of it is wrong.
      w.push(1, "exit", { end: { case: "code", value: 0 } });
      assert.equal(w.killed(), 1);
    }
    w.spawner.close();
  }
});

test("a frame whose handling throws stops its channel alone, the log has the stack, and the next call gets a new one", async (t) => {
  // A throw in the handling of a frame stands in for any defect there: in a check of the guest
  // agent's frame, or in the Harness's own code that takes the answer.
  const from = Buffer.from;
  t.mock.method(Buffer, "from", function (this: unknown, ...args: unknown[]) {
    // A message with a newline, and a forged line after it.
    const made = (from as (...a: unknown[]) => Buffer).apply(this, args);
    if (args[0] instanceof ArrayBuffer && made.equals(from("throw"))) {
      throw new RangeError("Maximum call stack size exceeded\njr2.incident kind=forged");
    }
    return made;
  });
  let n = 0;
  const w = wire({
    reply: (f) => fromGuest(f.call, "readResult", { data: new TextEncoder().encode(n++ === 0 ? "throw" : "hi") }),
  });
  const { spawner, lines, opened: starts } = w;
  await assert.rejects(
    spawner.read("/x"),
    (err: Error) =>
      err instanceof SpawnerGoneError &&
      err.message === "the Harness could not handle a frame of the guest agent before the read of /x was answered",
  );
  // The line in the form, then the frames of the stack; the message is in error= alone, escaped.
  const threw = lines.find((l) => l.startsWith("jr2.harness action=frame-threw "));
  assert.ok(threw, lines.join("\n"));
  const [line, ...frames] = threw.split("\n");
  assert.equal(
    line,
    'jr2.harness action=frame-threw error="RangeError: Maximum call stack size exceeded\\njr2.incident kind=forged" ' +
      'msg="the Harness could not handle a frame of the guest agent"',
  );
  assert.ok(frames.length > 0 && frames.every((f) => f.startsWith("    at ")), "the log has the stack");
  assert.ok(!lines.some((l) => l.includes("the guest agent sent")), "the log does not blame the guest agent");
  for (let i = 0; i < 1000 && starts() < 2; i++) await sleep(10);
  assert.equal((await spawner.read("/y")).toString(), "hi");
  spawner.close();
});
