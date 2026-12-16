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
// Not an emptyDir `sizeLimit`: on a disk-backed emptyDir the kubelet evicts the whole pod when the
// folder passes it, so one long output would lose the Workspace (ADR-0021). On a memory-backed one,
// a full folder is ENOSPC on pi's write stream, for which pi has no listener while the command runs.
//
// The domain only reads this folder, so the Harness lists and removes its files in its own process.
//
// On the guest agent's connection (ADR-0084) the Sandbox does not see this folder: the Harness copies
// each file into a folder of the Agents' TMPDIR (`copyOutputToSandbox`), and prunes that folder by
// the same rule, through the spawner's `readdir`, `stat` and `unlink` (`OutputFolder` with `files`).
// The times there are the Sandbox's clock.

import { logLine } from "./log-line.ts";
import { open, unlink } from "node:fs/promises";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { FileOps } from "./spawner.ts";

/** What the folder keeps after a call, besides the newest file and the files of calls in flight. */
export const OUTPUT_KEEP_BYTES = 256 * 1024 * 1024;

/** The bound on one output folder. One for the process: every conversation's `bash` writes there. */
export class OutputFolder {
  readonly #dir: string;
  readonly #keepBytes: number;
  readonly #files: FileOps | undefined;
  readonly #inFlight = new Map<number, number>();
  #next = 0;

  /** `files`: the folder is the Sandbox's, reached through the spawner (ADR-0084). */
  constructor(dir: string, keepBytes = OUTPUT_KEEP_BYTES, files?: FileOps) {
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
    } catch {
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
 * connection takes a write of this size (`MAX_GUEST_QUEUE`, 64 MiB, base64 included). */
export const OUTPUT_COPY_BYTES = 32 * 1024 * 1024;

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
