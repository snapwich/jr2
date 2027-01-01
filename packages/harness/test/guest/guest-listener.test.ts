// The Harness's listener for the guest agent, and the spawner client on its connection (ADR-0058,
// ADR-0084). Everything a connection sends is data of the Sandbox. The claims: a connection with a
// hello that is wrong, too long or too late is destroyed and told nothing; no more than 4 are in the
// handshake or the hello at once; a new good connection replaces the live one; garbage after the
// hello ends that connection and never the Harness; the open calls fail when a connection ends, and
// the next connection serves; the real guest agent with another pinned key never connects.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { connect as tcpConnect, type Socket } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import {
  GuestListener,
  GuestTransport,
  MAX_GUEST_QUEUE,
  type GuestConnection,
} from "../../src/guest/guest-listener.ts";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { Spawner, SpawnerGoneError } from "../../src/guest/spawner.ts";
import { guestChildPolicy } from "../../src/guest/children.ts";
import { atHarness } from "../../src/guest/guest-frame.ts";
import { guestProbeEnv, testGuestBinary } from "../support/children.ts";
import { fromGuest, readsSent, type Sent } from "../support/guest-wire.ts";

const VALUE = "the-value-of-this-sandbox";

async function listener(
  opts: { helloMs?: number } = {},
): Promise<{ l: GuestListener; port: number; got: GuestConnection[]; logs: string[] }> {
  const kc = makeKeyCert();
  const logs: string[] = [];
  const l = new GuestListener({
    keyPem: kc.keyPem,
    certPem: kc.certPem,
    value: VALUE,
    log: (x) => logs.push(x),
    ...opts,
  });
  const got: GuestConnection[] = [];
  l.onGuest((c) => got.push(c));
  const { port } = await l.listening;
  return { l, port, got, logs };
}

async function tlsTo(port: number, session?: Buffer): Promise<TLSSocket> {
  const s = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, minVersion: "TLSv1.3", session });
  s.on("error", () => {});
  await once(s, "secureConnect");
  return s;
}

/** Resolves with the bytes that `s` received when it closed, or rejects after `ms`. */
async function closed(s: Socket, ms = 3_000): Promise<string> {
  let got = "";
  s.on("data", (c: Buffer) => (got += c.toString()));
  if (s.destroyed || s.closed) return got;
  const timer = setTimeout(() => s.destroy(new Error("not closed in time")), ms);
  await new Promise<void>((resolve, reject) =>
    s.once("close", () => {
      clearTimeout(timer);
      if (s.errored?.message === "not closed in time") reject(new Error(`not closed within ${ms} ms`));
      else resolve();
    }),
  );
  return got;
}

const hello = (value = VALUE) => fromGuest(0, "hello", { value });

test("a good hello hands the connection over, with what came after the hello", async () => {
  const { l, port, got } = await listener();
  const s = await tlsTo(port);
  s.write(Buffer.concat([hello(), Buffer.from("after")]));
  for (let i = 0; i < 200 && got.length === 0; i++) await sleep(10);
  assert.equal(got.length, 1);
  assert.equal(got[0]!.rest.toString(), "after");
  assert.equal(l.pending, 0);
  s.destroy();
  l.close();
});

test("a connection with a kept session resumes nothing: the Harness proves its key again", async () => {
  const { l, port, got } = await listener();
  const first = await tlsTo(port);
  const session = once(first, "session");
  first.write(hello());
  const second = await tlsTo(port, (await session)[0] as Buffer);
  assert.equal(second.isSessionReused(), false);
  second.write(hello());
  for (let i = 0; i < 200 && got.length < 2; i++) await sleep(10);
  assert.equal(got.length, 2, "a full handshake and a good hello are taken");
  first.destroy();
  second.destroy();
  l.close();
});

test("a good hello that comes one byte at a time is taken", async () => {
  const { l, port, got } = await listener();
  const s = await tlsTo(port);
  s.setNoDelay(true);
  for (const b of hello()) {
    s.write(Buffer.from([b]));
    await sleep(1);
  }
  for (let i = 0; i < 200 && got.length === 0; i++) await sleep(10);
  assert.equal(got.length, 1);
  assert.equal(got[0]!.rest.length, 0);
  s.destroy();
  l.close();
});

/** The start of a frame: the length that it says, and the first bytes of its message. */
function startOf(length: number, ...message: number[]): Buffer {
  const b = Buffer.alloc(4 + 16);
  b.writeUInt32BE(length);
  b.set(message, 4);
  return b;
}

for (const [name, line, why] of [
  ["the wrong value", hello("another-sandbox"), "value"],
  ["a value of another length", hello("x"), "value"],
  ["a hello with an empty value", hello(""), "value"],
  ["a hello with no value", fromGuest(0, "hello"), "value"],
  ["another first frame", fromGuest(0, "memoryPeak", { peakBytes: 5n, limitBytes: 9n }), "value"],
  ["a hello with the number of a call", Buffer.from(hello()).fill(1, 5, 6), "value"],
  [
    "a hello with a field more",
    Buffer.concat([
      startOf(2 + 2 + 4 + 2).subarray(0, 4),
      Buffer.from("080012060a02616110 01".replaceAll(" ", ""), "hex"),
    ]),
    "value",
  ],
  ["bytes that are no frame", Buffer.from("hello there, this is no frame"), "hello"],
  ["a length of 0", Buffer.alloc(4), "hello"],
  // A Hello whose value reaches the end of 300 bytes: its start says so, and no more of it is read.
  ["a hello longer than 256 bytes", startOf(300, 0x08, 0, 0x12, 0xa7, 0x02, 0x0a, 0xa4, 0x02), "hello"],
  // A ReadResult of the call 1 that reaches the end of 60 MiB: the listener never holds it.
  ["the start of a large answer", startOf(7 + (60 << 20), 0x08, 1, 0x42, 0x80, 0x80, 0x80, 0x1e), "value"],
] as const) {
  test(`${name}: the connection is destroyed and told nothing`, async () => {
    const { l, port, got, logs } = await listener();
    const s = await tlsTo(port);
    s.write(line);
    assert.equal(await closed(s), "", "no byte to a refused connection");
    assert.equal(got.length, 0);
    assert.equal(l.pending, 0);
    // The reason is a word of the code, as the Effector's listener for guest agents writes it.
    assert.ok(
      logs.some((x) =>
        new RegExp(`^jr2\\.harness action=refuse listener=guest-agent reason=${why} msg="[^"]*was refused: `).test(x),
      ),
      logs.join("\n"),
    );
    assert.ok(
      logs.every((x) => !x.includes(VALUE) && !x.includes("another")),
      "the log holds no byte of the connection",
    );
    l.close();
  });
}

test("a slow hello is destroyed when its time is over, and a slow handshake too", async () => {
  const { l, port, got } = await listener({ helloMs: 300 });
  const s = await tlsTo(port);
  s.write(hello().subarray(0, 10));
  const raw = tcpConnect({ host: "127.0.0.1", port });
  raw.on("error", () => {});
  const t0 = Date.now();
  await closed(s);
  await closed(raw);
  assert.ok(Date.now() - t0 >= 250, "not before its time");
  assert.equal(got.length, 0);
  assert.equal(l.pending, 0);
  l.close();
});

test("at most 4 connections are in the handshake or the hello: a fifth is destroyed at once", async () => {
  const { l, port, got } = await listener();
  const half: Socket[] = [];
  for (let i = 0; i < 4; i++) {
    const s = tcpConnect({ host: "127.0.0.1", port });
    s.on("error", () => {});
    await once(s, "connect");
    half.push(s);
  }
  for (let i = 0; i < 100 && l.pending < 4; i++) await sleep(10);
  assert.equal(l.pending, 4);
  const fifth = tcpConnect({ host: "127.0.0.1", port });
  fifth.on("error", () => {});
  await closed(fifth, 1_000);
  // Each that leaves frees its place: a good connection is served again.
  for (const s of half) s.destroy();
  for (let i = 0; i < 100 && l.pending > 0; i++) await sleep(10);
  assert.equal(l.pending, 0);
  const good = await tlsTo(port);
  good.write(hello());
  for (let i = 0; i < 200 && got.length === 0; i++) await sleep(10);
  assert.equal(got.length, 1);
  good.destroy();
  l.close();
});

test("a new good connection replaces the live one, whose socket is destroyed", async () => {
  const { l, port, got } = await listener();
  const first = await tlsTo(port);
  first.write(hello());
  for (let i = 0; i < 200 && got.length < 1; i++) await sleep(10);
  const second = await tlsTo(port);
  second.write(hello());
  await closed(first);
  assert.equal(got.length, 2);
  assert.ok(got[0]!.socket.destroyed);
  assert.ok(!got[1]!.socket.destroyed);
  second.destroy();
  l.close();
});

/** A fake guest agent: says its hello, then answers each frame with `answer`. */
async function fakeGuest(port: number, answer: (frame: Sent) => Buffer | undefined): Promise<TLSSocket> {
  const s = await tlsTo(port);
  s.write(hello());
  const read = readsSent();
  s.on("data", (c: Buffer) => {
    for (const f of read(c)) {
      const reply = answer(f);
      if (reply !== undefined) s.write(reply);
    }
  });
  return s;
}

async function spawnerOnGuest(
  bounds: { maxQueue?: number; fileOpMs?: number } = {},
): Promise<{ spawner: Spawner; port: number; logs: string[] }> {
  const kc = makeKeyCert();
  const logs: string[] = [];
  const l = new GuestListener({ keyPem: kc.keyPem, certPem: kc.certPem, value: VALUE });
  const spawner = new Spawner({ transport: new GuestTransport(l, bounds), log: (x) => logs.push(x) });
  const { port } = await l.listening;
  return { spawner, port, logs };
}

const statOk = (f: Sent) => fromGuest(f.call, "statResult", { kind: 2, size: 1n, mtimeMs: 1n, realpath: "/" });

test("a call waits for the guest agent's connection, and is answered on it", async () => {
  const { spawner, port } = await spawnerOnGuest();
  const answer = spawner.stat("/");
  await sleep(50);
  const g = await fakeGuest(port, statOk);
  assert.equal((await answer).kind, "directory");
  g.destroy();
  spawner.close();
});

test("a flood of garbage after the hello ends that connection and its open calls, never the Harness; the next connection serves", async () => {
  const { spawner, port, logs } = await spawnerOnGuest();
  const open = spawner.stat("/");
  const bad = await fakeGuest(port, () => undefined);
  // 8 MiB of random bytes.
  const junk = Buffer.alloc(8 << 20);
  for (let i = 0; i < junk.length; i++) junk[i] = (i * 2654435761) >>> 24;
  bad.write(junk);
  await assert.rejects(
    open,
    (err: Error) => err instanceof SpawnerGoneError && /the guest agent sent/.test(err.message),
  );
  await closed(bad);
  assert.ok(logs.some((x) => /the next connection of the guest agent is waited for/.test(x)));
  const good = await fakeGuest(port, statOk);
  assert.equal((await spawner.stat("/")).kind, "directory");
  good.destroy();
  spawner.close();
});

test("a frame that never ends throws nothing, and a close fails the open call", async () => {
  const { spawner, port } = await spawnerOnGuest();
  const open = spawner.read("/x");
  const g = await fakeGuest(port, () => undefined);
  g.write(fromGuest(1, "readResult", { data: Buffer.alloc(8 << 20) }).subarray(0, 4 << 20));
  await sleep(100);
  spawner.close();
  await assert.rejects(open, SpawnerGoneError);
  await closed(g);
});

test("when the connection ends, the open calls fail; a spawn's error says that its process may still run", async () => {
  const { spawner, port } = await spawnerOnGuest();
  const proc = spawner.spawn({ argv: ["sleep", "30"], env: {}, cwd: "/" });
  const file = spawner.stat("/");
  const g = await fakeGuest(port, (f) =>
    f.kind === "spawn" ? fromGuest(f.call, "started", { pid: 4242 }) : undefined,
  );
  assert.equal(await proc.started, 4242);
  g.destroy();
  await assert.rejects(
    proc.exited,
    /the guest agent's connection ended before the answer came; the process may still run/,
  );
  await assert.rejects(file, SpawnerGoneError);
  const again = await fakeGuest(port, statOk);
  assert.equal((await spawner.stat("/")).kind, "directory");
  again.destroy();
  spawner.close();
});

test("a drain keeps the live connection, and waits for no other: when it ends, the open and the later calls fail at once (ADR-0031, ADR-0021)", async () => {
  const { spawner, port, logs } = await spawnerOnGuest();
  let answers = true;
  const g = await fakeGuest(port, (f) => (answers ? statOk(f) : undefined));
  assert.equal((await spawner.stat("/")).kind, "directory");
  spawner.drain();
  assert.equal((await spawner.stat("/")).kind, "directory", "the live connection serves a Turn that drains");
  answers = false;
  const open = spawner.stat("/");
  g.destroy();
  await assert.rejects(open, SpawnerGoneError);
  await assert.rejects(spawner.stat("/"), SpawnerGoneError);
  const { opened } = spawner.readStream("/", "session.jsonl", { max: 1024 });
  await assert.rejects(opened, SpawnerGoneError);
  await assert.rejects(spawner.spawn({ argv: ["true"], env: {}, cwd: "/" }).exited, SpawnerGoneError);
  assert.equal(logs.filter((x) => x.includes("action=channel-ended")).length, 1, logs.join("\n"));
  spawner.close();
});

test("a drain ends the calls that wait for the guest agent's next connection, also when the last one ended just before it", async () => {
  const { spawner, port } = await spawnerOnGuest();
  const g = await fakeGuest(port, statOk);
  assert.equal((await spawner.stat("/")).kind, "directory");
  g.destroy();
  await sleep(50);
  const waits = spawner.stat("/");
  spawner.drain();
  await assert.rejects(waits, SpawnerGoneError);
  await assert.rejects(spawner.stat("/"), SpawnerGoneError);
  spawner.close();
});

test("after the connection ends, a signal to a spawn never goes to the pid that the guest agent gave (ADR-0084)", async () => {
  const { spawner, port } = await spawnerOnGuest();
  // A process of the Harness's own pod, whose pid a hostile guest agent names as its spawn's.
  const local = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const pid = local.pid!;
  const proc = spawner.spawn({ argv: ["sleep", "30"], env: {}, cwd: "/" });
  const g = await fakeGuest(port, (f) => (f.kind === "spawn" ? fromGuest(f.call, "started", { pid }) : undefined));
  assert.equal(await proc.started, pid);
  g.destroy();
  await assert.rejects(proc.exited, SpawnerGoneError);
  proc.signal("SIGKILL");
  await sleep(100);
  assert.doesNotThrow(() => process.kill(pid, 0), "the Harness's own process was signalled");
  process.kill(-pid, "SIGKILL");
  spawner.close();
});

test("the real guest agent with another pinned key never connects, and says why", async () => {
  const { l, port, got } = await listener();
  const other = makeKeyCert();
  const guest = spawn(testGuestBinary(), [], {
    env: {
      ...guestProbeEnv(),
      JR2_GUEST_HARNESS: `127.0.0.1:${port}`,
      JR2_GUEST_HARNESS_KEY: other.publicKey,
      JR2_GUEST_HARNESS_VALUE: VALUE,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  guest.stderr.on("data", (c: Buffer) => (said += c.toString()));
  for (let i = 0; i < 300 && !/does not carry the Harness's Ed25519 key/.test(said); i++) await sleep(10);
  guest.kill("SIGKILL");
  assert.match(said, /does not carry the Harness's Ed25519 key/);
  assert.equal(got.length, 0);
  l.close();
});

test("the real guest agent gives the Harness the value of the Harness's listener, never the Effector's (ADR-0084)", async () => {
  const kc = makeKeyCert();
  const l = new GuestListener({ keyPem: kc.keyPem, certPem: kc.certPem, value: VALUE, log: () => {} });
  const got: GuestConnection[] = [];
  l.onGuest((c) => got.push(c));
  const { port } = await l.listening;
  const guest = spawn(testGuestBinary(), [], {
    env: {
      ...guestProbeEnv(),
      JR2_GUEST_HARNESS: `127.0.0.1:${port}`,
      JR2_GUEST_HARNESS_KEY: kc.publicKey,
      JR2_GUEST_HARNESS_VALUE: VALUE,
      // The Effector's group: an address where nothing listens, and a value of its own.
      JR2_GUEST_EFFECTOR: "127.0.0.1:1",
      JR2_GUEST_EFFECTOR_KEY: makeKeyCert().publicKey,
      JR2_GUEST_EFFECTOR_VALUE: "the-value-of-the-effector",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    for (let i = 0; i < 500 && got.length === 0; i++) await sleep(10);
    assert.equal(got.length, 1, "the Harness's listener accepted the guest agent's hello");
  } finally {
    guest.kill("SIGKILL");
    l.close();
  }
});

test("the real guest agent with a config that is wrong exits 1 with one line", async () => {
  const guest = spawn(testGuestBinary(), [], {
    env: {
      ...guestProbeEnv(),
      JR2_GUEST_HARNESS: "127.0.0.1:1",
      JR2_GUEST_HARNESS_KEY: "short",
      JR2_GUEST_HARNESS_VALUE: VALUE,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  guest.stderr.on("data", (c: Buffer) => (said += c.toString()));
  const [code] = (await once(guest, "exit")) as [number];
  assert.equal(code, 1);
  assert.match(
    said,
    /^jr2\.guest action=exit step=config error="JR2_GUEST_HARNESS_KEY is not base64 of a 32-byte Ed25519 public key"\n$/,
  );
});

// ─── the bounds on a guest agent's connection (ADR-0084) ──────────────────────

test("the bounds of a guest agent's connection are 64 MiB: the frame that it sends, and the bytes that wait for it", () => {
  assert.equal(atHarness.bound("read_result"), 64 * 1024 * 1024);
  assert.equal(MAX_GUEST_QUEUE, 64 * 1024 * 1024);
});

test("a frame longer than 64 MiB from a guest agent ends that connection and its open calls; the next connection serves", async () => {
  const { spawner, port, logs } = await spawnerOnGuest();
  const failed = assert.rejects(
    spawner.read("/big"),
    (err: Error) => err instanceof SpawnerGoneError && /refuses \(length/.test(err.message),
  );
  const g = await fakeGuest(port, () => undefined);
  // The length of an answer of 64 MiB and one byte: the Harness does not wait for the rest.
  g.write(startOf(64 * 1024 * 1024 + 1, 0x08, 1, 0x42));
  await failed;
  await closed(g);
  assert.ok(logs.some((x) => /refuses \(length/.test(x)));
  const again = await fakeGuest(port, statOk);
  assert.equal((await spawner.stat("/")).kind, "directory");
  again.destroy();
  spawner.close();
});

test("more than 64 MiB that wait to be written to a guest agent that does not read end that connection", async () => {
  const { spawner, port, logs } = await spawnerOnGuest();
  const g = await tlsTo(port);
  g.write(hello());
  // The guest agent reads nothing from here on.
  g.pause();
  const failed = [assert.rejects(spawner.stat("/"), SpawnerGoneError)];
  await sleep(100);
  // Writes of 8 MiB each: the queue passes 64 MiB at the ninth or before, and then the connection ends.
  const data = Buffer.alloc(8 << 20, 0x62);
  for (let i = 0; i < 12; i++) failed.push(assert.rejects(spawner.write(`/f${i}`, data), SpawnerGoneError));
  await Promise.all(failed);
  // A paused socket sees the close when it reads again.
  g.resume();
  await closed(g);
  assert.ok(
    logs.some((x) => /bytes waited to be written to a guest agent that does not read/.test(x)),
    logs.join("\n"),
  );
  spawner.close();
});

test("a queue of more than 64 MiB that waits for a guest agent that has not connected ends that channel", async () => {
  const kc = makeKeyCert();
  const l = new GuestListener({ keyPem: kc.keyPem, certPem: kc.certPem, value: VALUE });
  const logs: string[] = [];
  const spawner = new Spawner({ transport: new GuestTransport(l, { maxQueue: 1 << 20 }), log: (x) => logs.push(x) });
  const big = spawner.write("/big", Buffer.alloc(1 << 20));
  await assert.rejects(big, SpawnerGoneError);
  assert.ok(
    logs.some((x) => /waited for the guest agent's connection/.test(x)),
    logs.join("\n"),
  );
  spawner.close();
});

test("payloads that wait for room go in order, and each waits for the one before it", async () => {
  // A quarter of this queue is less than one payload, so each goes alone.
  const { spawner, port, logs } = await spawnerOnGuest({ maxQueue: 2 << 20 });
  const wrote: string[] = [];
  const g = await fakeGuest(port, (f) => {
    wrote.push(f.body.path as string);
    return fromGuest(f.call, "done");
  });
  const names = Array.from({ length: 12 }, (_, i) => `/f${i}`);
  const done: Promise<void>[] = [];
  for (const name of names) {
    void spawner.whenRoom(1 << 20, () => done.push(spawner.write(name, Buffer.alloc(1 << 20))));
  }
  await spawner.whenRoom(0, () => {});
  await Promise.all(done);
  assert.deepEqual(wrote, names);
  assert.deepEqual(logs, []);
  g.destroy();
  spawner.close();
});

test("a guest agent that does not read makes no room: its connection ends in the time of a file op, and what waited goes on", async () => {
  const { spawner, port, logs } = await spawnerOnGuest({ fileOpMs: 300 });
  const g = await tlsTo(port);
  g.write(hello());
  await sleep(100);
  g.pause();
  // A spawn has no time limit, so only the wait for room can find that nobody reads.
  const proc = spawner.spawn({ argv: ["cat"], env: {}, cwd: "/", stdin: true });
  const part = Buffer.alloc(1 << 20);
  let sends = 0;
  const all = Array.from({ length: 40 }, () =>
    spawner.whenRoom(part.length, () => {
      sends++;
      proc.write(part);
    }),
  );
  await assert.rejects(proc.exited, /did not read what waits for it in 0\.3 s/);
  await Promise.all(all);
  assert.equal(sends, 40);
  assert.ok(logs.some((x) => /did not read what waits for it/.test(x)));
  g.destroy();
  spawner.close();
});

// ─── the `env` op (ADR-0084) ──────────────────────────────────────────────────

test("env answers the Sandbox's start env as data; a wrong or oversized answer ends the connection", async () => {
  const { spawner, port } = await spawnerOnGuest();
  const start = JSON.parse(`{"PATH":"/usr/bin","__proto__":"a name","EMPTY":""}`) as Record<string, string>;
  const g = await fakeGuest(port, (f) => fromGuest(f.call, "envResult", { env: start }));
  const env = await spawner.env();
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.EMPTY, "");
  assert.equal(Object.getOwnPropertyDescriptor(env, "__proto__")?.value, "a name", "a name stays a name");
  assert.equal(Object.getPrototypeOf(env), Object.prototype);
  g.destroy();
  spawner.close();
  const fill = (n: number, value: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`N${i}`, value]));
  const wrong: Array<[string, Record<string, string>, RegExp]> = [
    ["a name with =", { "A=B": "x" }, /value: env_result\.env\.key/],
    ["an empty name", { "": "x" }, /value: env_result\.env\.key/],
    ["a NUL in a value", { A: "x\u0000y" }, /value: env_result\.env\)/],
    ["a value over 128 KiB", { A: "x".repeat(128 * 1024 + 1) }, /value: env_result\.env\)/],
    ["too many names", fill(4097, ""), /value: env_result\.env\)/],
    ["more than 2 MiB in all", fill(20, "x".repeat(120_000)), /an env answer that is too large/],
    // 1.2 million characters, and 3.6 MB.
    ["more than 2 MiB of bytes in all", fill(30, "\u20ac".repeat(40_000)), /an env answer that is too large/],
  ];
  for (const [what, bad, words] of wrong) {
    const { spawner, port } = await spawnerOnGuest();
    const conn = await fakeGuest(port, (f) => fromGuest(f.call, "envResult", { env: bad }));
    await assert.rejects(
      spawner.env(),
      (err: Error) => err instanceof SpawnerGoneError && words.test(err.message),
      what,
    );
    await closed(conn);
    spawner.close();
  }
});

test("the start waits for the guest agent's first connection with no time limit, and then gives env its own time (ADR-0064, ADR-0084)", async () => {
  const kc = makeKeyCert();
  const l = new GuestListener({ keyPem: kc.keyPem, certPem: kc.certPem, value: VALUE });
  // A file op has 100 ms here. The guest agent dials after four times that: its Sandbox waited for a node.
  const transport = new GuestTransport(l, { fileOpMs: 100 });
  const { port } = await l.listening;
  const policy = guestChildPolicy({ transport, standIns: new Map(), granted: [] });
  await sleep(400);
  const env = { PATH: "/usr/bin", HOME: "/home/jr2", TMPDIR: "/tmp" };
  const g = await fakeGuest(port, (f) => fromGuest(f.call, "envResult", { env }));
  const children = await policy;
  assert.equal(children.env.PATH, "/usr/bin");
  g.destroy();
  children.spawner.close();
});

test("after the first connection, the env has its own time: a guest agent that connects late and does not answer fails at the file op's limit (ADR-0084)", async () => {
  const kc = makeKeyCert();
  const l = new GuestListener({ keyPem: kc.keyPem, certPem: kc.certPem, value: VALUE });
  const transport = new GuestTransport(l, { fileOpMs: 150 });
  const { port } = await l.listening;
  const policy = guestChildPolicy({ transport, standIns: new Map(), granted: [] });
  // The guest agent dials after twice the file op's limit, and then never answers.
  await sleep(300);
  const g = await fakeGuest(port, () => undefined);
  const connectedAt = Date.now();
  await assert.rejects(policy, /did not answer the env in 0\.15 s/);
  // The limit counts from the connection, not from the start of the wait.
  assert.ok(Date.now() - connectedAt >= 100, "the env failed before its own time");
  g.destroy();
  transport.close();
});

test("the wait for the first connection ends when the transport is closed", async () => {
  const kc = makeKeyCert();
  const l = new GuestListener({ keyPem: kc.keyPem, certPem: kc.certPem, value: VALUE });
  const transport = new GuestTransport(l);
  await l.listening;
  const first = transport.connected();
  transport.close();
  await assert.rejects(first, /closed before its first connection/);
});
