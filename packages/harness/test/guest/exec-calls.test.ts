// The calls of an exec (ADR-0067, ADR-0090): real programs and real files through a real guest agent,
// then the routes through `app.request()`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_PROGRAMS,
  MAX_EXEC_STREAM_CHARACTERS,
  type ExecAnswer,
  type ExecCall,
  type ExecCallState,
  type ExecStream,
} from "@jr2/agent-protocol/wire";
import { headAndBytes, readHeadAndBytes } from "@jr2/agent-protocol/head-and-bytes";
import type { ChildPolicy } from "../../src/guest/children.ts";
import { ExecCalls } from "../../src/guest/exec-calls.ts";
import { FileOpError } from "../../src/guest/spawner.ts";
import { harnessApp } from "../../src/server/app.ts";
import { ends } from "../support/alive.ts";
import { testChildren } from "../support/children.ts";
import { fromGuest, wire } from "../support/guest-wire.ts";

const node = process.execPath;
const children = testChildren({ tmp: tmpdir() });
const NONE = new Uint8Array();

/** A work root with one Worktree, `app/fix`. */
function rig(opts: { keepSettled?: number; heldBytes?: number; unreadMs?: number } = {}) {
  const work = mkdtempSync(join(tmpdir(), "jr2-calls-"));
  const tree = join(work, "app/fix");
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, ".git"), "gitdir: /elsewhere\n");
  return { work, tree, calls: new ExecCalls({ children, workRoot: work, ...opts }) };
}
const program = (argv: string[], more: Partial<Extract<ExecCall, { call: "program" }>> = {}): ExecCall => ({
  call: "program",
  argv,
  timeoutMs: 10_000,
  maxOutput: 4096,
  ...more,
});
const js = (code: string, ...args: string[]): string[] => [node, "-e", code, ...args];

async function ended(calls: ExecCalls, id: string, n = 1): Promise<{ state: ExecCallState; out: string; err: string }> {
  for (;;) {
    const read = await calls.read(id, n, 1_000);
    assert.ok(read, `call ${n} is known`);
    if (read.state.state === "running") continue;
    const [out, err] = read.bytes.map((b) => Buffer.from(b).toString());
    return { state: read.state, out: out ?? "", err: err ?? "" };
  }
}
const answer = (state: ExecCallState): ExecAnswer => {
  assert.ok(state.state === "settled", JSON.stringify(state));
  return state.answer;
};

test("a program: argv is never shell text, its variables are over the Sandbox's env, its stdin is the bytes, and stdout and stderr are apart", async () => {
  const { tree, calls } = rig();
  mkdirSync(join(tree, "pkg"));
  const marker = join(tree, "pwned");
  const arg = `x; touch ${marker} && $(id) | cat`;
  const code = `let all = ""; process.stdin.on("data", (d) => (all += d)).on("end", () => {
    process.stdout.write(JSON.stringify([process.argv[1], process.env.CI, !!process.env.PATH, process.cwd(), all]));
    process.stderr.write("words"); process.exitCode = 3; });`;
  const req = program(js(code, arg), { worktree: tree, cwd: "pkg", env: { CI: "yes" }, stdin: true });
  assert.equal(calls.start("e", 1, req, Buffer.from("in é")), "started");
  const { state, out, err } = await ended(calls, "e");
  assert.deepEqual(JSON.parse(out), [arg, "yes", true, join(tree, "pkg"), "in é"]);
  assert.equal(err, "words");
  assert.deepEqual(answer(state), {
    call: "program",
    outcome: "exited",
    code: 3,
    stdout: Buffer.byteLength(out),
    stderr: 5,
    cut: false,
  });
  assert.equal(existsSync(marker), false, "nothing interpreted the argument");
});

test("a program that writes more than its bound keeps the first half and the last half; one that writes the bound is whole", async () => {
  const { calls } = rig();
  calls.start(
    "e",
    1,
    program(js(`process.stdout.write("a".repeat(70000) + "b".repeat(70000))`), { maxOutput: 100 }),
    NONE,
  );
  const long = await ended(calls, "e");
  assert.equal(long.out, "a".repeat(50) + "b".repeat(50));
  assert.equal((answer(long.state) as { cut: boolean }).cut, true);
  calls.start("e", 2, program(js(`process.stdout.write("0123456789")`), { maxOutput: 10 }), NONE);
  const whole = await ended(calls, "e", 2);
  assert.equal(whole.out, "0123456789");
  assert.equal((answer(whole.state) as { cut: boolean }).cut, false);
  calls.start("e", 3, program(js(`process.stdout.write("0123456789")`), { maxOutput: 1 }), NONE);
  assert.equal((await ended(calls, "e", 3)).out, "9");
});

test("`not-started` has its reason apart: no such program, no folder, no Worktree root", async () => {
  const { work, tree, calls } = rig();
  const reason = async (n: number, req: ExecCall): Promise<string> => {
    calls.start("e", n, req, NONE);
    const { state, out, err } = await ended(calls, "e", n);
    const a = answer(state) as { outcome: string; reason: string };
    assert.equal(a.outcome, "not-started");
    assert.equal(out + err, "");
    return a.reason;
  };
  assert.match(await reason(1, program(["no-such-program"], { worktree: tree })), /could not start no-such-program/);
  assert.match(
    await reason(2, program(["true"], { worktree: join(work, "app/gone") })),
    /no folder .*app\/gone: cut the Worktree first/,
  );
  assert.match(await reason(3, program(["true"], { worktree: join(work, "app") })), /no Worktree root/);
  assert.match(await reason(4, program(["true"], { worktree: tree, cwd: "gone" })), /no folder .*fix\/gone/);
  assert.match(await reason(5, program(["true"], { worktree: tree, cwd: ".git" })), /no folder .*fix\/\.git/);
});

test("the timeout and a kill end the process group, children included", async () => {
  const { calls } = rig();
  const code = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1e3)"]);
    process.stdout.write(String(c.pid)); setInterval(() => {}, 1e3);`;
  calls.start("e", 1, program(js(code), { timeoutMs: 1_500 }), NONE);
  const late = await ended(calls, "e");
  assert.equal((answer(late.state) as { outcome: string }).outcome, "timeout");
  await ends(Number(late.out));

  calls.start("e", 2, program(js(code)), NONE);
  while ((await calls.stream("e", 2, { offset: 0, waitMs: 1_000 }))!.stream === "");
  assert.equal(calls.kill("e", 2), true);
  const killed = await ended(calls, "e", 2);
  const a = answer(killed.state) as { outcome: string; signal: string };
  assert.deepEqual([a.outcome, a.signal], ["killed", "SIGKILL"]);
  await ends(Number(killed.out));
  assert.equal(calls.kill("e", 2), false, "it had ended");
});

test("a call runs once, and a kill or a delete that comes before its start keeps it from running", async () => {
  const { work, calls } = rig();
  const marker = join(work, "ran");
  const mark = program(js(`require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x")`));
  assert.equal(calls.start("once", 1, mark, NONE), "started");
  assert.equal(calls.start("once", 1, mark, NONE), "exists");
  await ended(calls, "once");
  assert.equal(calls.start("once", 1, mark, NONE), "exists");

  calls.kill("k", 1);
  assert.equal(calls.start("k", 1, mark, NONE), "exists");
  assert.equal((answer((await ended(calls, "k")).state) as { outcome: string }).outcome, "killed");
  calls.forget("f", 1);
  assert.equal(calls.start("f", 1, mark, NONE), "exists");
  assert.equal(await calls.read("f", 1), undefined);
  calls.forgetAll("all");
  assert.equal(calls.start("all", 7, mark, NONE), "exists");
  assert.equal(calls.kill("all", 7), false);
  // A kill in the same moment as the start, before the program runs.
  calls.start("now", 1, mark, NONE);
  calls.kill("now", 1);
  assert.equal((answer((await ended(calls, "now")).state) as { outcome: string }).outcome, "killed");
  assert.equal(readFileSync(marker, "utf8"), "x");
});

test("a delete of a running program kills it, wakes its reader, and the reader reads that the call is not known", async () => {
  const { calls } = rig();
  calls.start("e", 1, program(js(`process.stdout.write(String(process.pid)); setInterval(() => {}, 1e3)`)), NONE);
  let pid = "";
  while (pid === "") pid = (await calls.stream("e", 1, { offset: 0, waitMs: 1_000 }))!.stream;
  const read = calls.read("e", 1, 60_000);
  calls.forgetAll("e");
  assert.equal(await read, undefined);
  await ends(Number(pid));
});

test("one Effect runs at most 8 programs at one time, and another Effect has its own 8", async () => {
  const { calls } = rig();
  const wait = program(js("setInterval(() => {}, 1e3)"));
  for (let n = 1; n <= MAX_EXEC_PROGRAMS; n++) assert.equal(calls.start("e", n, wait, NONE), "started");
  assert.equal(calls.start("e", 9, wait, NONE), "busy");
  assert.equal(calls.start("e", 10, { call: "exists", path: "a" }, NONE), "started", "a file call is no program");
  assert.equal(calls.start("other", 1, wait, NONE), "started");
  calls.kill("e", 1);
  await ended(calls, "e", 1);
  assert.equal(calls.start("e", 9, wait, NONE), "started", "a busy answer left no mark");
  calls.forgetAll("e");
  calls.forgetAll("other");
});

test("the file calls: write makes its folders, read has a bound, exists follows a link; a failure has the code of the guest agent", async () => {
  const { tree, calls } = rig();
  let n = 0;
  const run = async (req: ExecCall, bytes: Uint8Array = NONE) => {
    calls.start("e", ++n, req, bytes);
    return ended(calls, "e", n);
  };
  const at = { worktree: tree };
  const wrote = await run({ ...at, call: "write", path: "a/b/c.bin" }, Uint8Array.of(0, 255, 10));
  assert.deepEqual(answer(wrote.state), { call: "write" });
  assert.deepEqual([...readFileSync(join(tree, "a/b/c.bin"))], [0, 255, 10]);
  symlinkSync(join(tree, "a"), join(tree, "link"));
  await run({ ...at, call: "write", path: "link/d.txt" }, Buffer.from("hello"));
  const read = await run({ ...at, call: "read", path: "a/d.txt", maxOutput: 5 });
  assert.deepEqual([answer(read.state), read.out], [{ call: "read", size: 5 }, "hello"]);
  const long = answer((await run({ ...at, call: "read", path: "a/d.txt", maxOutput: 4 })).state);
  assert.deepEqual(long, { call: "failed", error: "ETOOLARGE", reason: "a/d.txt is longer than 4 bytes" });
  const none = answer((await run({ ...at, call: "read", path: "none", maxOutput: 4 })).state) as { error: string };
  assert.equal(none.error, "ENOENT");
  const there = async (path: string) => answer((await run({ ...at, call: "exists", path })).state);
  assert.deepEqual(await there("link/d.txt"), { call: "exists", exists: true });
  assert.deepEqual(await there(join(tree, "a/d.txt")), { call: "exists", exists: true }, "an absolute path");
  assert.deepEqual(await there("a/d.txt/x"), { call: "exists", exists: false });
  const nowhere = answer((await run({ worktree: join(tree, "a"), call: "exists", path: "d.txt" })).state);
  assert.match((nowhere as { reason: string }).reason, /no Worktree root/);
});

test("a delete during the checks of a file call, or between its steps, keeps the rest from running", async () => {
  // Each step of the guest agent waits until the test ends it, so the delete is between two of them.
  const steps: { op: string; end: (err?: Error) => void }[] = [];
  const step = (op: string) => () =>
    new Promise<unknown>((resolve, reject) => {
      steps.push({ op, end: (err) => (err === undefined ? resolve({ kind: "directory" }) : reject(err)) });
    });
  const spawner = {
    stat: step("stat"),
    read: step("read"),
    write: step("write"),
    mkdir: step("mkdir"),
    whenRoom: async (_bytes: number, send: () => void) => send(),
  };
  const calls = new ExecCalls({ children: { env: {}, spawner: spawner as unknown as ChildPolicy["spawner"] } });
  const at = { worktree: "/work/app/fix", path: "a/b" };
  const each: ExecCall[] = [
    { ...at, call: "write" },
    { ...at, call: "read", maxOutput: 5 },
    { ...at, call: "exists" },
  ];
  for (const req of each) {
    steps.length = 0;
    calls.start(req.call, 1, req, NONE);
    steps[0]!.end();
    await sleep(1);
    // The second check of the Worktree waits.
    calls.forgetAll(req.call);
    steps[1]!.end();
    await sleep(1);
    assert.deepEqual(
      steps.map((s) => s.op),
      ["stat", "stat"],
      `a deleted ${req.call} does nothing`,
    );
  }
  // No folder yet: the write makes it and writes again, but not after a delete.
  steps.length = 0;
  calls.start("folder", 1, { call: "write", path: "a/b" }, NONE);
  await sleep(1);
  calls.forget("folder", 1);
  steps[0]!.end(new FileOpError("ENOENT", "no such folder", "a/b"));
  await sleep(1);
  assert.deepEqual(
    steps.map((s) => s.op),
    ["write"],
  );
  steps.length = 0;
  calls.start("again", 1, { call: "write", path: "a/b" }, NONE);
  await sleep(1);
  steps[0]!.end(new FileOpError("ENOENT", "no such folder", "a/b"));
  await sleep(1);
  calls.forget("again", 1);
  steps[1]!.end();
  await sleep(1);
  assert.deepEqual(
    steps.map((s) => s.op),
    ["write", "mkdir"],
  );
});

test("a guest agent that goes away, or that cannot read the exit code, is `unknown`, never an exit", async () => {
  const spawned = (end: Buffer | undefined) =>
    wire({
      reply: (f) =>
        f.kind === "stat"
          ? fromGuest(f.call, "statResult", { kind: 2, size: 0n, mtimeMs: 0, realpath: "/work" })
          : f.kind === "spawn"
            ? Buffer.concat([fromGuest(f.call, "started", { pid: 42 }), ...(end ? [end] : [])])
            : undefined,
    });
  const gone = spawned(undefined);
  const calls = new ExecCalls({ children: { env: {}, spawner: gone.spawner } });
  calls.start("e", 1, program(["make"]), NONE);
  await sleep(50);
  gone.spawner.close();
  const { state } = await ended(calls, "e");
  assert.equal(state.state, "unknown", JSON.stringify(state));
});

test("the stream for the feed: both outputs in order, by offset, in parts of a bound; with no offset it starts at the end", async () => {
  const { calls } = rig();
  const size = MAX_EXEC_STREAM_CHARACTERS + 10;
  calls.start("e", 1, program(js(`process.stdout.write("x".repeat(${size}))`)), NONE);
  await ended(calls, "e");
  const first = (await calls.stream("e", 1, { offset: 0 }))!;
  assert.deepEqual([first.stream.length, first.next, first.ended], [size - 10, size - 10, false]);
  assert.deepEqual(await calls.stream("e", 1, { offset: first.next }), {
    stream: "x".repeat(10),
    next: size,
    ended: true,
  });
  assert.deepEqual(await calls.stream("e", 1), { stream: "", next: size, ended: true });
  assert.equal(await calls.stream("e", 2), undefined);
});

test("the newest settled calls stay for a reader; one that went cannot start again", async () => {
  const { calls } = rig({ keepSettled: 2 });
  for (const n of [1, 2, 3]) {
    calls.start("e", n, { call: "exists", path: "a" }, NONE);
    await ended(calls, "e", n);
  }
  assert.equal(await calls.read("e", 1), undefined);
  assert.ok(await calls.read("e", 2));
  assert.equal(calls.start("e", 1, { call: "exists", path: "a" }, NONE), "exists");
});

/** Wait for the end of a program, and do not read its answer. */
async function endedUnread(calls: ExecCalls, id: string): Promise<void> {
  while (!(await calls.stream(id, 1, { offset: 0 }))!.ended) await sleep(20);
}

test("the outputs of all Effects have one bound: a start above it starts nothing, and only an output that was read makes room", async () => {
  const { tree, calls } = rig({ heldBytes: 4096 });
  const code = 'process.stdout.write("o".repeat(1024)); process.stderr.write("e".repeat(1024))';
  const full = program(js(code), { maxOutput: 1024 });
  const marks = join(tree, "marks");
  const third = program(js(`require("fs").appendFileSync(${JSON.stringify(marks)}, "x")`), { maxOutput: 1024 });
  assert.equal(calls.start("a", 1, full, NONE), "started");
  assert.equal(calls.start("b", 1, full, NONE), "started");
  assert.equal(
    calls.start("c", 1, third, NONE),
    "busy",
    "two programs that run count with the most that they can write",
  );
  await Promise.all(["a", "b"].map((id) => endedUnread(calls, id)));
  assert.equal(calls.start("c", 1, third, NONE), "busy", "two that ended count with what they wrote");
  assert.equal(
    calls.start("c", 2, { call: "exists", path: "a" }, NONE),
    "started",
    "a call with no output needs no room",
  );
  assert.equal((await ended(calls, "b")).out.length, 1024);
  assert.equal(calls.start("c", 1, third, NONE), "started");
  assert.equal(await calls.read("b", 1), undefined, "the output that was read made room");
  assert.equal((await ended(calls, "a")).out.length, 1024, "the older one, which nobody had read, is there");
  await ended(calls, "c");
  assert.equal(readFileSync(marks, "utf8"), "x");
});

// The memory of the `harness` container is measured with this bound (ADR-0060, 768Mi): a larger one needs a new measure. A
// bound below the output of one program would keep that program from starting, for ever.
test("with the Harness's own bound, two programs with the largest output run at one time, whole, and a third waits for one of them", async () => {
  const { tree, calls } = rig();
  const go = join(tree, "go");
  const fill = `const b = Buffer.alloc(${MAX_EXEC_OUTPUT_BYTES}, "o"); process.stdout.write(b); process.stderr.write(b)`;
  const held = `const fs = require("fs"); const t = setInterval(() => { if (!fs.existsSync(${JSON.stringify(go)})) return; clearInterval(t); ${fill} }, 20)`;
  const largest = program(js(held), { maxOutput: MAX_EXEC_OUTPUT_BYTES, timeoutMs: 60_000 });
  assert.equal(calls.start("a", 1, largest, NONE), "started");
  assert.equal(calls.start("b", 1, largest, NONE), "started");
  const least = program(js(""), { maxOutput: 1 });
  assert.equal(calls.start("c", 1, least, NONE), "busy", "two such programs hold the whole bound, 64 MiB");
  writeFileSync(go, "");
  for (const id of ["a", "b"]) {
    const { state, out, err } = await ended(calls, id);
    assert.deepEqual(answer(state), {
      call: "program",
      outcome: "exited",
      code: 0,
      stdout: MAX_EXEC_OUTPUT_BYTES,
      stderr: MAX_EXEC_OUTPUT_BYTES,
      cut: false,
    });
    assert.deepEqual([out.length, err.length], [MAX_EXEC_OUTPUT_BYTES, MAX_EXEC_OUTPUT_BYTES]);
  }
  assert.equal(calls.start("c", 1, least, NONE), "started");
});

// What 4 Scripts can have in flight at one moment by the Orchestrator's bound of 32 MiB for each (ADR-0090). The connection
// to the guest agent ends when more than 64 MiB wait on it (ADR-0084), and each call in flight is lost with it.
test("the large writes of 4 Scripts that start at one moment all end as written, and a program that runs beside them goes on", async () => {
  const { work, tree, calls } = rig();
  const go = join(tree, "go");
  const beside = js(
    `const fs = require("fs"); setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) process.exit(7); }, 20)`,
  );
  assert.equal(calls.start("beside", 1, program(beside, { timeoutMs: 60_000 }), NONE), "started");
  const size = 15 << 20;
  const writes = ["a", "b", "c", "d"].flatMap((id) => [1, 2].map((n) => ({ id, n, path: `${id}-${n}.bin` })));
  for (const [i, { id, n, path }] of writes.entries()) {
    assert.equal(calls.start(id, n, { call: "write", path }, Buffer.alloc(size, i + 1)), "started");
  }
  for (const [i, { id, n, path }] of writes.entries()) {
    assert.deepEqual(answer((await ended(calls, id, n)).state), { call: "write" });
    assert.ok(readFileSync(join(work, path)).equals(Buffer.alloc(size, i + 1)), path);
  }
  writeFileSync(go, "");
  assert.equal((answer((await ended(calls, "beside")).state) as { code: number }).code, 7);
});

test("the large stdin of each of 8 programs that start at one moment arrives whole", async () => {
  const { calls } = rig();
  const count = js('let n = 0; process.stdin.on("data", (b) => (n += b.length)).on("end", () => console.log(n))');
  const size = MAX_EXEC_OUTPUT_BYTES;
  const ids = ["a", "b", "c", "d"].flatMap((id) => [1, 2].map((n) => ({ id, n })));
  for (const { id, n } of ids) {
    const req = program(count, { stdin: true, timeoutMs: 60_000 });
    assert.equal(calls.start(id, n, req, Buffer.alloc(size, "i")), "started");
  }
  for (const { id, n } of ids) {
    const { state, out } = await ended(calls, id, n);
    assert.equal((answer(state) as { outcome: string }).outcome, "exited");
    assert.equal(out, `${size}\n`);
  }
});

test("an output that no reader came for makes room for the next call", async () => {
  const { calls } = rig({ heldBytes: 2048, unreadMs: 0 });
  const full = program(js('process.stdout.write("o".repeat(1024))'), { maxOutput: 1024 });
  calls.start("a", 1, full, NONE);
  await endedUnread(calls, "a");
  assert.equal(calls.start("b", 1, full, NONE), "started");
  assert.equal(await calls.read("a", 1), undefined);
});

test("the routes: a head and bytes in and out, 201 then 200, the stream, the kill, 429, the deletes; a bad call is 400", async () => {
  const { calls } = rig();
  const app = harnessApp({ runSubmissionFor: () => async () => {}, calls, longPollMs: 1_000 });
  const post = (path: string, head: unknown, bytes: Uint8Array[] = []) =>
    app.request(path, { method: "POST", body: headAndBytes(head, bytes) });
  const cat = program(js("process.stdin.pipe(process.stdout)"), { stdin: true });
  assert.equal((await post("/exec/e/calls/1", cat, [Buffer.from("in")])).status, 201);
  assert.equal((await post("/exec/e/calls/1", cat, [Buffer.from("in")])).status, 200);
  let read: { head: unknown; bytes: Uint8Array };
  do {
    const res = await app.request("/exec/e/calls/1?live=long-poll");
    assert.equal(res.status, 200);
    read = readHeadAndBytes(new Uint8Array(await res.arrayBuffer()), 1 << 20) as typeof read;
  } while ((read.head as ExecCallState).state === "running");
  assert.equal(Buffer.from(read.bytes).toString(), "in");
  const stream = (await (await app.request("/exec/e/calls/1/stream?offset=0")).json()) as ExecStream;
  assert.deepEqual(stream, { stream: "in", next: 2, ended: true });
  const kill = await app.request("/exec/e/calls/2/kill", { method: "POST" });
  assert.deepEqual(await kill.json(), { killed: true });
  const wait = program(js("setInterval(() => {}, 1e3)"));
  for (let n = 3; n < 11; n++) assert.equal((await post(`/exec/e/calls/${n}`, wait)).status, 201);
  assert.equal((await post("/exec/e/calls/11", wait)).status, 429);
  assert.equal((await app.request("/exec/e/calls/1", { method: "DELETE" })).status, 204);
  assert.equal((await app.request("/exec/e/calls/1")).status, 404);
  assert.equal((await app.request("/exec/e/calls", { method: "DELETE" })).status, 204);
  assert.equal((await post("/exec/e/calls/12", wait)).status, 200, "the Effect ended: nothing starts");
  assert.equal((await app.request("/exec/e/calls/12/stream")).status, 404);

  assert.equal((await post("/exec/b/calls/0", wait)).status, 400);
  assert.equal((await post("/exec/b/calls/1", { ...wait, worktree: "/tmp/x" })).status, 400);
  assert.equal((await post("/exec/b/calls/1", wait, [Buffer.from("no stdin")])).status, 400);
  assert.equal((await app.request("/exec/b/calls/1", { method: "POST", body: "{}" })).status, 400);
  assert.equal((await app.request("/exec/b/calls/1/stream?offset=x")).status, 400);
  const huge = new Uint8Array(4 + (1 << 20) + (16 << 20) + 1);
  assert.equal((await app.request("/exec/b/calls/1", { method: "POST", body: huge })).status, 413);

  const menu = harnessApp({ runSubmissionFor: () => async () => {}, calls, menuOnly: true });
  assert.equal((await menu.request("/exec/e/calls/1")).status, 403);
  const none = harnessApp({ runSubmissionFor: () => async () => {} });
  assert.equal((await none.request("/exec/e/calls", { method: "DELETE" })).status, 501);
});
