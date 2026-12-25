// The Harness's output folder (`/run/jr2/harness/output`, a folder of the Harness folder, ADR-0076):
// where pi's `bash` keeps the whole output of a long command, one file for each call, which the
// model reads by the path in the result. Nothing of pi removes a file there, and the Harness folder
// is an emptyDir on disk (in the Kata case, a block device of the guest, ADR-0085), so without a
// bound a long conversation of long commands fills it.
//
// The bound: after each `bash` call, the Harness removes the oldest files until the folder holds at
// most `OUTPUT_KEEP_BYTES`, and it always keeps the newest file. It never removes a file that a call
// in flight can still write or read: only a file last changed before the oldest call in flight
// started. So the folder holds at most `OUTPUT_KEEP_BYTES`, plus the newest file, plus the files of
// the calls in flight. A model that reads a removed file gets the error of a missing file.
//
// Not an emptyDir `sizeLimit` alone: on a disk-backed emptyDir the kubelet evicts the whole pod when
// the folder passes it, so one long output would lose the Workspace (ADR-0021). On a memory-backed
// one, a full folder is ENOSPC on pi's write stream, for which pi has no listener while the command
// runs. So the file of one call is bounded too, while the call runs (`OutputBound`): at most
// `OUTPUT_COPY_BYTES`, its head and its tail.
//
// The domain only reads this folder, so the Harness lists and removes its files in its own process.
//
// On the guest agent's connection (ADR-0084) the Sandbox does not see this folder: the Harness copies
// each file into a folder of the Agents' TMPDIR (`copyOutputToSandbox`), and prunes that folder by
// the same rule, through the spawner's `readdir`, `stat` and `unlink` (`OutputFolder` with `files`).
// The times there are the Sandbox's clock. One readdir gives at most `MAX_READDIR` names (guest.proto),
// so a folder there that an Agent filled with more files is not pruned, and the log says so. jr2's own
// files pass the bound long before that count.

import { logLine } from "@jr2/agent-protocol/log-line";
import { open, unlink } from "node:fs/promises";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { JoinedBytes } from "../lib/joined-bytes.ts";
import { FileOpError, MAX_READDIR, TOO_LARGE, type FileOps } from "../guest/spawner.ts";

/** What the folder keeps after a call, besides the newest file and the files of calls in flight. */
export const OUTPUT_KEEP_BYTES = 256 * 1024 * 1024;

/** The bound on one output folder. One for the process: every conversation's `bash` writes there. */
export class OutputFolder {
  readonly #dir: string;
  readonly #keepBytes: number;
  readonly #files: FileOps | undefined;
  readonly #inFlight = new Map<number, number>();
  readonly #log: (line: string) => void;
  #next = 0;
  /** The log has the line of a folder that is not pruned: it comes once, until a prune is good again. */
  #said = false;

  /** `files`: the folder is the Sandbox's, reached through the spawner (ADR-0084). */
  constructor(
    dir: string,
    keepBytes = OUTPUT_KEEP_BYTES,
    files?: FileOps,
    log: (line: string) => void = (line) => console.error(line),
  ) {
    this.#log = log;
    this.#dir = dir;
    this.#keepBytes = keepBytes;
    this.#files = files;
  }

  /** A `bash` call starts: the answer ends it, and then prunes the folder. */
  call(): () => void {
    const id = this.#next++;
    this.#inFlight.set(id, Date.now());
    return () => {
      this.#inFlight.delete(id);
      void this.prune();
    };
  }

  /** Remove the oldest files over the bound. A file that cannot be read or removed is left. In this
   * process's own folder it is done when it returns; in the Sandbox's, when its promise settles. */
  prune(): void | Promise<void> {
    if (this.#files !== undefined) return this.#pruneIn(this.#files);
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return;
    }
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const name of names) {
      const path = join(this.#dir, name);
      try {
        const st = statSync(path);
        if (st.isFile()) files.push({ path, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Gone already.
      }
    }
    for (const file of this.#over(files)) {
      try {
        unlinkSync(file.path);
      } catch {
        // Removed by another prune, or not ours to remove: leave it.
      }
    }
  }

  /** The prune, in the Sandbox's folder: each look and each removal is the spawner's. */
  async #pruneIn(ops: FileOps): Promise<void> {
    let names: string[];
    try {
      names = await ops.readdir(this.#dir);
      this.#said = false;
    } catch (err) {
      if (err instanceof FileOpError && err.code === TOO_LARGE && !this.#said) {
        this.#said = true;
        this.#log(
          logLine("harness", [
            ["action", "output-not-pruned"],
            ["path", this.#dir],
            ["msg", `the folder has more than ${MAX_READDIR} names, so jr2 removes none of its old outputs`],
          ]),
        );
      }
      return;
    }
    const files: OutputFile[] = [];
    for (const name of names) {
      const path = join(this.#dir, name);
      try {
        const st = await ops.stat(path);
        if (st.kind === "file") files.push({ path, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Gone already.
      }
    }
    for (const file of this.#over(files)) await ops.unlink(file.path).catch(() => {});
  }

  /** The files to remove: the oldest over the bound, never the newest, never one that a call in
   * flight can still use. */
  #over(files: OutputFile[]): OutputFile[] {
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // A call in flight writes its file from its start on: a file changed since then can be its.
    const oldestCall = Math.min(Infinity, ...this.#inFlight.values());
    let kept = 0;
    const out: OutputFile[] = [];
    for (const [i, file] of files.entries()) {
      kept += file.size;
      if (i === 0 || kept <= this.#keepBytes || file.mtimeMs >= oldestCall) continue;
      out.push(file);
    }
    return out;
  }
}

type OutputFile = { path: string; size: number; mtimeMs: number };

/** The most of one whole output that is copied into the Sandbox: its last 32 MiB. The guest agent's
 * connection takes a write of this size (`MAX_GUEST_QUEUE`, 64 MiB). */
export const OUTPUT_COPY_BYTES = 32 * 1024 * 1024;

/** The first bytes of one call's output that go to pi while the call runs, before the bound holds the rest. */
export const OUTPUT_HEAD_BYTES = 1024 * 1024;

/** Room for the line that says what the bound did not keep. */
const OUTPUT_MARK_ROOM = 4096;

/** The last bytes of one call's output that the bound holds while the call runs, and gives to pi
 * when it ends. Head, line and tail together are at most `OUTPUT_COPY_BYTES`, so the copy into the
 * Sandbox keeps each byte that pi wrote. */
export const OUTPUT_TAIL_BYTES = OUTPUT_COPY_BYTES - OUTPUT_HEAD_BYTES - OUTPUT_MARK_ROOM;

/**
 * The bound on what one `bash` call writes to the Harness's output folder (ADR-0076). pi writes
 * each byte that it gets to the call's file in this process's TMPDIR, while the call runs, and has
 * no bound of its own. In a Custodian that folder is on the `harness-tmp` emptyDir, a disk volume
 * with a `sizeLimit`: past it the kubelet evicts the Workspace's Custodian, so one command that
 * prints more than the volume holds would lose the Workspace. So the bound stands between the shell
 * and pi: the first `OUTPUT_HEAD_BYTES` go to pi as they come; after them it holds only the last
 * `OUTPUT_TAIL_BYTES`, in this process's memory, and when the call ends it gives pi one line that
 * says how many bytes it did not keep, then the tail. The file is then at most `OUTPUT_COPY_BYTES`.
 *
 * Only the copy into the Sandbox reads the file (`copyOutputToSandbox`), and it keeps the last
 * `OUTPUT_COPY_BYTES`; pi's answer to the model is the last 50 KB. So a call below the bound is as
 * before, and a call above it gives the model the same last lines, with the head kept as well.
 */
export class OutputBound {
  readonly #send: (data: Buffer) => void;
  readonly #head: number;
  readonly #tail: number;
  readonly #log: (line: string) => void;
  /** How many bytes of the head came, and those that did not go on yet. */
  #headed = 0;
  readonly #first = new JoinedBytes();
  #sending: ReturnType<typeof setImmediate> | undefined;
  /** The bytes after the head: the last of them. */
  readonly #held = new JoinedBytes();
  #dropped = 0;
  #ended = false;

  constructor(
    send: (data: Buffer) => void,
    head = OUTPUT_HEAD_BYTES,
    tail = OUTPUT_TAIL_BYTES,
    log: (line: string) => void = (line) => console.error(line),
  ) {
    this.#log = log;
    this.#send = send;
    this.#head = head;
    this.#tail = tail;
  }

  /** The shell's output, as it comes. */
  data(chunk: Buffer): void {
    if (this.#ended || chunk.length === 0) return;
    let rest = chunk;
    if (this.#headed < this.#head) {
      const room = this.#head - this.#headed;
      if (rest.length <= room) {
        this.#headed += rest.length;
        this.#first.push(rest);
        // What comes in one turn of the event loop goes on together: pi's file holds each piece until the disk takes
        // it, and the guest agent chooses the size of a piece, down to 1 byte (ADR-0088).
        this.#sending ??= setImmediate(() => {
          try {
            this.#sendFirst();
          } catch (err) {
            // Nothing waits for this turn: the throw would end the Harness.
            this.#log(
              logLine("harness", [
                ["action", "listener-threw"],
                ["error", err instanceof Error ? err.message : String(err)],
                ["msg", "pi did not take a part of a bash call's output"],
              ]),
            );
          }
        });
        return;
      }
      // At the start of a character: a UTF-8 continuation byte is 10xxxxxx.
      let at = room;
      while (at > 0 && (rest[at]! & 0xc0) === 0x80) at--;
      this.#headed = this.#head;
      this.#first.push(rest.subarray(0, at));
      this.#sendFirst();
      rest = rest.subarray(at);
    }
    this.#held.push(rest);
    this.#dropped += this.#held.dropTo(this.#tail);
  }

  /** Gives pi the bytes of the head that wait. */
  #sendFirst(): void {
    clearImmediate(this.#sending);
    this.#sending = undefined;
    if (this.#first.size > 0) this.#send(this.#first.takeAll());
  }

  /** The call ended: the line, then the tail, go to pi. Nothing after this goes. */
  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#sendFirst();
    let tail = this.#held.takeAll();
    if (tail.length > this.#tail) {
      this.#dropped += tail.length - this.#tail;
      tail = tail.subarray(tail.length - this.#tail);
    }
    if (this.#dropped > 0) {
      // From the start of a character on.
      let at = 0;
      while (at < tail.length && (tail[at]! & 0xc0) === 0x80) at++;
      this.#dropped += at;
      tail = tail.subarray(at);
      this.#send(
        Buffer.from(
          `\n[jr2: ${this.#dropped} bytes of this output after its first ${this.#head} are not kept: ` +
            `the file keeps its first ${this.#head} and its last ${tail.length}]\n`,
        ),
      );
    }
    if (tail.length > 0) this.#send(tail);
  }
}

/** pi's words for a whole output's file, in a `bash` answer. */
const FULL_OUTPUT = /Full output: ([^\]\n]+)\]/g;

/**
 * Copy each whole output that `text` names from this process's output folder `local` into the
 * Sandbox's folder `remote`, through the spawner, and name the copy in the text (ADR-0084): the model
 * reads the path with `read` or `bash`, which run in the Sandbox. The file in this process's folder
 * is removed. Only a file of `local` is copied; an output over `OUTPUT_COPY_BYTES` keeps its last
 * bytes, under a line that says so. A copy that fails leaves the text as it was, and says why in `log`.
 */
export async function copyOutputToSandbox(
  text: string,
  local: string,
  remote: string,
  files: FileOps,
  log: (line: string) => void = (line) => console.error(line),
): Promise<string> {
  let out = text;
  for (const [, path] of [...text.matchAll(FULL_OUTPUT)]) {
    if (path === undefined || dirname(path) !== local) continue;
    const copy = join(remote, basename(path));
    try {
      await files.write(copy, await tailOf(path, OUTPUT_COPY_BYTES));
      await unlink(path).catch(() => {});
      out = out.replaceAll(path, copy);
    } catch (err) {
      log(
        logLine("harness", [
          ["action", "output-not-copied"],
          ["path", path],
          ["error", err instanceof Error ? err.message : String(err)],
          ["msg", "the whole output was not copied into the Sandbox (ADR-0084)"],
        ]),
      );
    }
  }
  return out;
}

/** The file, or its last `max` bytes under a line that says how many came before. */
async function tailOf(path: string, max: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, max);
    const data = Buffer.alloc(length);
    for (let done = 0; done < length; ) {
      const { bytesRead } = await handle.read(data, done, length - done, size - length + done);
      if (bytesRead === 0) break;
      done += bytesRead;
    }
    if (size <= max) return data;
    return Buffer.concat([
      Buffer.from(`[jr2: the first ${size - max} bytes of this output are not kept: the copy keeps its last ${max}]\n`),
      data,
    ]);
  } finally {
    await handle.close();
  }
}
