// The copy of a guest harness's session (ADR-0086): out of the Sandbox at the end of each Turn, and
// back before a resume. Each copy is a stream, so the Harness holds a few windows of the file, never
// all of it. A failure is said and changes nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ChildPolicy } from "../../src/guest/children.ts";
import { ClaudeSession, sessionPathInHome } from "../../src/claude-code/claude-session.ts";
import { FileOpError, Spawner, TOO_LARGE, type ReadStream, type StreamOpened } from "../../src/guest/spawner.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const MiB = 1024 * 1024;
/** The size of the session in the memory tests: far above what a stream holds. */
const SESSION_MIB = 48;
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PROJECT = "jr2-test";
const HOME = "/home/jr2";

/** The bytes of part `i` of the session: each part has its own bytes, so a check of the copy
 * finds a part in the wrong place. */
function part(i: number): Buffer {
  return Buffer.alloc(MiB, i % 251);
}

function sessionHash(parts: number): string {
  const hash = createHash("sha256");
  for (let i = 0; i < parts; i++) hash.update(part(i));
  return hash.digest("hex");
}

/** The memory of Buffers now, after a collection: what is still held. */
function held(): number {
  gc();
  gc();
  return process.memoryUsage().arrayBuffers;
}

/** A spawner with the stream calls that the test gives. Its `readFile` and `writeFile` are the
 * Spawner's own, on top of those streams. */
function children(ops: Partial<Pick<Spawner, "readStream" | "writeStream" | "stat" | "mkdir">>): ChildPolicy {
  const spawner = {
    readFile: Spawner.prototype.readFile,
    writeFile: Spawner.prototype.writeFile,
    stat: () => Promise.reject(new FileOpError("ENOENT", "no such file", "x")),
    mkdir: () => Promise.resolve(),
    ...ops,
  };
  return { env: {}, spawner: spawner as unknown as Spawner };
}

function session(dir: string, lines: string[]): ClaudeSession {
  const s = new ClaudeSession(dir, PROJECT, (line) => lines.push(line));
  s.set(ID);
  return s;
}

test("the copy out of the Sandbox is a stream: the Harness never holds the whole session (ADR-0086)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-session-"));
  try {
    let peak = 0;
    const base = held();
    let next = 0;
    const read: { root?: string; path?: string } = {};
    const c = children({
      readStream: (root, path) => {
        read.root = root;
        read.path = path;
        const body = new Readable({
          read() {
            // What the Harness holds while the bytes come, after a collection.
            if (next % 8 === 0) peak = Math.max(peak, held() - base);
            this.push(next < SESSION_MIB ? part(next++) : null);
          },
        });
        return { opened: Promise.resolve<StreamOpened>({ size: SESSION_MIB * MiB, links: 1 }), body } as ReadStream;
      },
    });
    const lines: string[] = [];
    await session(dir, lines).copyOut(c, HOME);
    peak = Math.max(peak, held() - base);
    assert.deepEqual(lines, []);
    assert.deepEqual([read.root, read.path], [HOME, sessionPathInHome(PROJECT, ID)]);
    const copy = readFileSync(join(dir, `${ID}.jsonl`));
    assert.equal(createHash("sha256").update(copy).digest("hex"), sessionHash(SESSION_MIB));
    assert.ok(peak < 16 * MiB, `the copy held ${(peak / MiB).toFixed(1)} MiB of a ${SESSION_MIB} MiB session`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the copy back into the Sandbox is a stream: the Harness never holds the whole session (ADR-0086)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-session-"));
  try {
    const lines: string[] = [];
    const s = session(dir, lines);
    // The copy of the end of the last Turn, written part by part.
    const copy = join(dir, `${ID}.jsonl`);
    writeFileSync(copy, "");
    for (let i = 0; i < SESSION_MIB; i++) writeFileSync(copy, part(i), { flag: "a" });
    let peak = 0;
    const base = held();
    const hash = createHash("sha256");
    let bytes = 0;
    let marked = 0;
    const written: { root?: string; path?: string } = {};
    const c = children({
      writeStream: (root, path) => {
        written.root = root;
        written.path = path;
        let finish!: (n: number) => void;
        const done = new Promise<number>((resolve) => (finish = resolve));
        const body = new Writable({
          write(chunk: Buffer, _enc, cb) {
            hash.update(chunk);
            bytes += chunk.length;
            if (bytes - marked >= 8 * MiB) {
              marked = bytes;
              peak = Math.max(peak, held() - base);
            }
            cb();
          },
          final(cb) {
            finish(bytes);
            cb();
          },
        });
        return { body, done };
      },
    });
    assert.equal(await s.restore(c, HOME), "put-back");
    assert.deepEqual([written.root, written.path], [HOME, sessionPathInHome(PROJECT, ID)]);
    assert.equal(hash.digest("hex"), sessionHash(SESSION_MIB));
    assert.ok(peak < 16 * MiB, `the copy held ${(peak / MiB).toFixed(1)} MiB of a ${SESSION_MIB} MiB session`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a copy out that fails is said, and the last copy stays with no part of the new one (ADR-0086)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-session-"));
  try {
    const lines: string[] = [];
    const s = session(dir, lines);
    writeFileSync(join(dir, `${ID}.jsonl`), "the last copy");
    const failing = (err: Error) =>
      children({
        readStream: () => {
          let sent = false;
          const body = new Readable({
            read() {
              if (!sent) {
                sent = true;
                this.push(Buffer.from("a part"));
              } else this.destroy(err);
            },
          });
          return { opened: Promise.resolve<StreamOpened>({ size: 100, links: 1 }), body } as ReadStream;
        },
      });
    await s.copyOut(failing(new Error("the channel closed")), HOME);
    assert.match(lines[0]!, /^jr2\.harness action=session-not-copied session=\S+ error="[^"]*the channel closed/);
    assert.deepEqual(readdirSync(dir).sort(), [`${ID}.jsonl`, "state.json"]);
    assert.equal(readFileSync(join(dir, `${ID}.jsonl`), "utf8"), "the last copy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session above the bound keeps no copy, not an earlier one: a restart starts a new session (ADR-0086)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-session-"));
  try {
    const lines: string[] = [];
    const s = session(dir, lines);
    // The copy of an earlier Turn, when the session was below the bound.
    writeFileSync(join(dir, `${ID}.jsonl`), "the copy of Turn 1");
    const opened = Promise.reject(new FileOpError(TOO_LARGE, "too large", "x"));
    opened.catch(() => {});
    await s.copyOut(children({ readStream: () => ({ opened, body: Readable.from([]) }) as ReadStream }), HOME);
    assert.match(
      lines[0]!,
      /^jr2\.harness action=session-too-large session=\S+ max_bytes=67108864 msg="[^"]*keeps no copy of it/,
    );
    assert.deepEqual(readdirSync(dir), ["state.json"]);
    // The container restarted: the file is not in the Sandbox, and there is no copy to put back.
    assert.equal(await s.restore(children({}), HOME), "none");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a copy out removes the part of a copy that a kill of the Harness left (ADR-0086)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-session-"));
  try {
    const lines: string[] = [];
    const s = session(dir, lines);
    const OLD = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
    writeFileSync(join(dir, `${OLD}.jsonl.tmp`), "a part of a copy of an earlier session");
    const c = children({
      readStream: () =>
        ({
          opened: Promise.resolve<StreamOpened>({ size: 5, links: 1 }),
          body: Readable.from([Buffer.from("a session")]),
        }) as ReadStream,
    });
    await s.copyOut(c, HOME);
    assert.deepEqual(lines, []);
    assert.deepEqual(readdirSync(dir).sort(), [`${ID}.jsonl`, "state.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a copy back that fails is said, and the Turn has no session to resume (ADR-0086)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-session-"));
  try {
    const lines: string[] = [];
    const s = session(dir, lines);
    writeFileSync(join(dir, `${ID}.jsonl`), "the last copy");
    const c = children({
      writeStream: () => {
        const err = new FileOpError("EEXIST", "the file is there", "x");
        const done = Promise.reject(err);
        done.catch(() => {});
        const body = new Writable({ write: (_c, _e, cb) => cb(err) });
        return { body, done };
      },
    });
    assert.equal(await s.restore(c, HOME), "none");
    assert.match(lines[0]!, /^jr2\.harness action=session-not-put-back session=\S+ error="[^"]*the file is there/);
    assert.ok(existsSync(join(dir, `${ID}.jsonl`)), "the copy stays");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
