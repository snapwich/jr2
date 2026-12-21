// REDTEAM track H (validation of the red-team report of v0.12.0, 2026-12-20). Each test states an
// invariant of the Sandbox boundary and FAILS while the defect is present: it is the failing-first
// test of its fix. The tests of a defect run only with JR2_REDTEAM=1, so the package's default gate
// stays green until the fixes land (then take the switch away):
//   JR2_REDTEAM=1 node --test --test-timeout=120000 --test-global-setup=../../scripts/test-tmpdir.ts test/guest-exit.redteam.test.ts
//
// TH-1 (new; it is H-9 part 1 with the REAL guest agent). The guest agent sends a spawn's `exit`
// only when the spawn's pipes were quiet for 100 ms after its process ended (`GraceAfterExit`,
// effector/internal/spawner/spawner.go: "the grace counts from the end of the last send"). So a
// process that holds the pipe and writes one byte more often than that keeps `exit` away for ever.
// It needs no replaced program: a child that leaves the process group (`setsid`) outlives the
// Harness's kill of the group, and Workspace code of the seat's uid can also open the pipe of a
// process that it did not start (`/proc/<pid>/fd/1`, track C's C-1). Each wait of the Harness for
// `exit` has no bound: `GuestClaudeProcess.end` (the Turn's token is live while it waits),
// `runIn`, `runGuest`, `checkClaudeVersion`.
//
// H-9 part 2 (the report's): a stream read whose serving side sends one byte inside each `fileOpMs`
// never meets a time limit.
//
// M-9 (the report's): a `readdir` answer's names and a `stat` answer's `realpath` have no bound of
// length.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runIn } from "../src/children.ts";
import { GuestClaudeProcess } from "../src/claude-process.ts";
import { Spawner, type ChannelSink, type SpawnerTransport } from "../src/spawner.ts";
import { testChildren } from "./support/children.ts";

/** A test of a defect that is present today: it runs only on request. */
const rt = process.env.JR2_REDTEAM === "1" ? test : test.skip;

/** A program of the Sandbox: it starts a writer in a session of its own, which writes one line to
 * the inherited stdout each 50 ms, and then waits. The writer's pid goes to `pidFile`. */
const holder = (pidFile: string): string[] => [
  "sh",
  "-c",
  `setsid sh -c 'echo $$ > ${pidFile}; while :; do echo x; sleep 0.05; done' & sleep 300`,
];

function killWriter(pidFile: string): void {
  try {
    process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
  } catch {
    // It ended already.
  }
}

rt(
  "TH-1: runIn ends in a bounded time after its timeout, when a process outside the group writes into the pipe",
  async () => {
    const work = mkdtempSync(join(tmpdir(), "jr2-redteam-exit-"));
    const pidFile = join(work, "writer.pid");
    const children = testChildren({ work });
    let settled: string | undefined;
    const started = Date.now();
    const call = runIn(children, holder(pidFile), { cwd: work, timeoutMs: 500, maxBuffer: 64 * 1024 }).then(
      (r) => (settled = `ended: ${r.error?.message.slice(0, 60) ?? `code ${r.code}`}`),
    );
    await Promise.race([call, sleep(10_000)]);
    const at = Date.now() - started;
    const writerLives = existsSync(pidFile) && existsSync(`/proc/${readFileSync(pidFile, "utf8").trim()}`);
    console.log(
      `TH-1 runIn: ${at} ms after the start (timeout 500 ms): the call ${settled ?? "has NOT ended"}; the writer lives: ${writerLives}`,
    );
    killWriter(pidFile);
    // The control: with the writer gone, the pipes are quiet and `exit` comes.
    const control = Date.now();
    await Promise.race([call, sleep(5_000)]);
    console.log(
      `TH-1 runIn control: ${Date.now() - control} ms after the writer was killed: the call ${settled ?? "has NOT ended"}`,
    );
    children.spawner.close();
    assert.notEqual(
      settled?.startsWith("ended") && at < 10_000 ? "ok" : undefined,
      undefined,
      "9.5 s after its timeout, runIn still waits for the guest agent's exit frame",
    );
  },
);

rt(
  "TH-1: GuestClaudeProcess.end resolves in a bounded time after SIGKILL, when a process outside the group writes into the pipe",
  async () => {
    const work = mkdtempSync(join(tmpdir(), "jr2-redteam-exit-"));
    const pidFile = join(work, "writer.pid");
    const children = testChildren({ work });
    let proc: GuestClaudeProcess | undefined;
    const spawned = children.spawner.spawn(
      {
        argv: holder(pidFile),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        cwd: work,
        stdin: true,
        tied: true,
        guestHarness: true,
      },
      { onStdout: (chunk) => proc?.out(chunk), onStderr: (chunk) => proc?.err(chunk) },
    );
    proc = new GuestClaudeProcess(spawned);
    // The Turn's reader reads the stream, as the Agent SDK does.
    proc.stdout.on("data", () => {});
    await sleep(1_000);
    let ended = false;
    const started = Date.now();
    const end = proc.end(200).then(() => (ended = true));
    await Promise.race([end, sleep(10_000)]);
    const at = Date.now() - started;
    console.log(
      `TH-1 end(): ${at} ms after end(200) (SIGTERM, then SIGKILL after 200 ms): end() ${ended ? "resolved" : "has NOT resolved"}`,
    );
    const endedInTime = ended;
    killWriter(pidFile);
    const control = Date.now();
    await Promise.race([end, sleep(5_000)]);
    console.log(
      `TH-1 end() control: ${Date.now() - control} ms after the writer was killed: end() ${ended ? "resolved" : "has NOT resolved"}`,
    );
    children.spawner.close();
    assert.ok(
      endedInTime,
      "10 s after SIGTERM and SIGKILL, GuestClaudeProcess.end still waits: the Turn's token is live in proxy during this wait",
    );
  },
);

// ─── a fake channel: what a replaced guest agent can send ─────────────────────

type Sent = Record<string, unknown> & { op: string; id?: string };

function wire(opts: { fileOpMs?: number } = {}) {
  const sent: Sent[] = [];
  let sink: ChannelSink | undefined;
  let killed = 0;
  const transport: SpawnerTransport = {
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

rt(
  "H-9 (2): a stream read that gets one byte inside each time limit does not stay open for 20 time limits",
  async () => {
    const fileOpMs = 100;
    const w = wire({ fileOpMs });
    // The read of a guest harness's session (`ClaudeSession.copyOut`): one read, with a max of 64 MiB.
    const { opened, body } = w.spawner.readStream("/home/jr2", "session.jsonl", { max: 64 * 1024 * 1024 });
    let got = 0;
    let failed: string | undefined;
    body.on("data", (c: Buffer) => (got += c.length));
    body.on("error", (e: Error) => (failed = e.message.slice(0, 80)));
    opened.catch((e: Error) => (failed = e.message.slice(0, 80)));
    const id = w.sent.find((f) => f.op === "stream-read" || f.id !== undefined)!.id!;
    w.push({ id, op: "opened", size: 64 * 1024 * 1024, links: 1 });
    const started = Date.now();
    // One byte each 60 ms, for 20 time limits.
    while (Date.now() - started < 20 * fileOpMs && failed === undefined && w.killed() === 0) {
      w.push({ id, op: "data", data: Buffer.from("x").toString("base64") });
      await sleep(60);
    }
    const at = Date.now() - started;
    const hours = Math.round((64 * 1024 * 1024 * 59) / 3600);
    console.log(
      `H-9(2): after ${at} ms (${Math.round(at / fileOpMs)} time limits of ${fileOpMs} ms) the read has ${got} bytes and is ${failed === undefined && w.killed() === 0 ? "still OPEN" : `ended (${failed ?? "channel killed"})`}. At the real limit of 60 s, one byte each 59 s holds a read of 64 MiB for ${hours} hours.`,
    );
    const open = failed === undefined && w.killed() === 0;
    w.spawner.close();
    assert.ok(!open, "a read that moves one byte in each time limit has no limit in all");
  },
);

rt("M-9: a readdir answer with a name of 1 MiB, and a stat answer with a realpath of 1 MiB, are refused", async () => {
  const w = wire();
  const long = "n".repeat(1024 * 1024);
  const names = w.spawner.readdir("/work/app/.pi/skills", { max: 4096 });
  await sleep(10);
  w.push({ id: w.sent.at(-1)!.id, op: "ok", names: [long] });
  const gotNames = await names.then(
    (n) => `accepted: 1 name of ${n[0]!.length} bytes (the max counts names, not bytes)`,
    (e: Error) => `refused: ${e.message.slice(0, 60)}`,
  );
  const w2 = wire();
  const stat = w2.spawner.stat("/work/app");
  await sleep(10);
  w2.push({ id: w2.sent.at(-1)!.id, op: "ok", kind: "directory", size: 1, mtimeMs: 1, realpath: `/${long}` });
  const gotStat = await stat.then(
    (s) => `accepted: a realpath of ${s.realpath.length} bytes`,
    (e: Error) => `refused: ${e.message.slice(0, 60)}`,
  );
  // A NUL in a name is refused today (`isEntryName`); in a realpath it is not.
  const w3 = wire();
  const stat3 = w3.spawner.stat("/work/app");
  await sleep(10);
  w3.push({ id: w3.sent.at(-1)!.id, op: "ok", kind: "directory", size: 1, mtimeMs: 1, realpath: "/a\0b" });
  const gotNul = await stat3.then(
    () => "accepted",
    (e: Error) => `refused: ${e.message.slice(0, 60)}`,
  );
  console.log(`M-9: readdir ${gotNames}; stat ${gotStat}; a realpath with a NUL is ${gotNul}`);
  w.spawner.close();
  w2.spawner.close();
  w3.spawner.close();
  assert.match(gotNames, /^refused/, "a name longer than NAME_MAX (255 bytes) is no name of a folder");
  assert.match(gotStat, /^refused/, "a realpath longer than PATH_MAX (4096 bytes) is no path");
  assert.match(gotNul, /^refused/, "a realpath with a NUL is no path");
});
