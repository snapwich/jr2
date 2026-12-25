// The Harness's output folder (ADR-0076, `output-folder.ts`): each `bash` call prunes it when it
// ends, oldest first, down to the bound, and keeps the newest file and the files of calls in flight.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutputBound, OutputFolder } from "../../src/tools/output-folder.ts";
import { FileOpError, type FileOps } from "../../src/guest/spawner.ts";
import { pruning } from "../../src/tools/working-tools.ts";

/** A file of `size` bytes, last changed `ageMs` ago. */
function file(dir: string, name: string, size: number, ageMs: number): void {
  writeFileSync(join(dir, name), Buffer.alloc(size));
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(join(dir, name), at, at);
}

test("a call that ends removes the oldest files over the bound, and keeps the newest file even when it is over", () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-output-"));
  file(dir, "pi-bash-a.log", 400, 40_000);
  file(dir, "pi-bash-b.log", 400, 30_000);
  file(dir, "pi-bash-c.log", 400, 20_000);
  const folder = new OutputFolder(dir, 1000);
  folder.call()();
  assert.deepEqual(readdirSync(dir).sort(), ["pi-bash-b.log", "pi-bash-c.log"]);
  file(dir, "pi-bash-d.log", 5000, 10_000);
  folder.prune();
  assert.deepEqual(readdirSync(dir).sort(), ["pi-bash-d.log"], "the newest stays, though it is over the bound");
});

test("a file that a call in flight can still use is not removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-output-"));
  file(dir, "old.log", 400, 60_000);
  const folder = new OutputFolder(dir, 100);
  const long = folder.call(); // started now: a file changed from now on can be its
  file(dir, "long-call.log", 400, -5_000);
  file(dir, "short-call.log", 400, -10_000);
  folder.call()();
  assert.deepEqual(readdirSync(dir).sort(), ["long-call.log", "short-call.log"]);
  long();
  assert.deepEqual(readdirSync(dir).sort(), ["short-call.log"]);
});

test("a Sandbox's folder with more names than a readdir gives is not pruned, and the log says it once", async () => {
  const lines: string[] = [];
  let large = true;
  const files = {
    readdir: async () => {
      if (large) throw new FileOpError("ETOOLARGE", "large", "/out");
      return [];
    },
  } as unknown as FileOps;
  const folder = new OutputFolder("/out", 10, files, (line) => void lines.push(line));
  await folder.prune();
  await folder.prune();
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /action=output-not-pruned path=\/out msg="the folder has more than 100001 names/);
  large = false;
  await folder.prune();
  large = true;
  await folder.prune();
  assert.equal(lines.length, 2);
});

test("pruning wraps bash: the folder is pruned after the call, also after a call that throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-output-"));
  const folder = new OutputFolder(dir, 0);
  const calls: string[] = [];
  const bash = pruning(
    {
      name: "bash",
      description: "",
      parameters: {} as never,
      execute: async (_id, params) => {
        const n = (params as { n: number }).n;
        file(dir, `${String(n)}.log`, 10, n === 1 ? 2_000 : 0);
        calls.push("ran");
        if ((params as { n: number }).n === 2) throw new Error("exit 1");
        return { content: [] };
      },
    },
    folder,
  );
  file(dir, "0.log", 10, 60_000);
  await bash.execute("1", { n: 1 } as never);
  assert.deepEqual(readdirSync(dir), ["1.log"]);
  await assert.rejects(bash.execute("2", { n: 2 } as never), /exit 1/);
  assert.deepEqual(readdirSync(dir), ["2.log"]);
  assert.equal(calls.length, 2);
});

/** What an `OutputBound` of `head` and `tail` gives on, for `chunks`. */
function bounded(chunks: string[], head: number, tail: number): string {
  const sent: Buffer[] = [];
  const bound = new OutputBound((data) => sent.push(Buffer.from(data)), head, tail);
  for (const c of chunks) bound.data(Buffer.from(c));
  bound.end();
  bound.data(Buffer.from("late"));
  return Buffer.concat(sent).toString("utf8");
}

test("an output below the bound goes on whole, with no line of jr2's", () => {
  assert.equal(bounded(["one\n", "two\n", "three\n"], 8, 8), "one\ntwo\nthree\n");
  assert.equal(bounded(["0123456789abcdef"], 8, 8), "0123456789abcdef", "head and tail together hold it");
});

test("the head goes on while the call runs, and a reader that throws ends nothing", async () => {
  const sent: string[] = [];
  const lines: string[] = [];
  const bound = new OutputBound(
    (data) => {
      if (sent.push(data.toString()) === 1) throw new Error("no room");
    },
    8,
    8,
    (line) => void lines.push(line),
  );
  bound.data(Buffer.from("on"));
  bound.data(Buffer.from("e "));
  await tick();
  bound.data(Buffer.from("two"));
  await tick();
  assert.deepEqual(sent, ["one ", "two"]);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /action=listener-threw .*no room/);
  bound.end();
  assert.equal(sent.length, 2);
});

test("an output above the bound keeps its head and its last bytes, and says how many it did not keep", () => {
  const out = bounded(["head-", "x".repeat(100), "-the-end"], 5, 8);
  assert.equal(
    out,
    "head-\n[jr2: 100 bytes of this output after its first 5 are not kept: the file keeps its first 5 and its last 8]\n-the-end",
  );
});

test("the bound cuts at the start of a character", () => {
  // "é" is two bytes: the head ends before it, and the tail starts after a cut one.
  const out = bounded(["ab\u00e9", "y".repeat(20), "\u00e9z"], 3, 2);
  assert.ok(out.startsWith("ab\n[jr2: "), out);
  assert.ok(out.endsWith("]\nz"), out);
  assert.ok(!out.includes("\ufffd"), "no character is cut in two");
});
