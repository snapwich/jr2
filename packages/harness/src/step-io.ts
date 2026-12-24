// The seam of jr2's own steps (ADR-0075, ADR-0076, ADR-0080): the cut, the bundle step of a
// Handoff, its landing and its take. A step is code of the Harness. What it runs and what it reads
// or writes is in the Sandbox, so a step reaches the Sandbox through this seam alone:
//
//   - `run`: one program (git, git-lfs), started in the Sandbox to its end, with its output bounded.
//   - the file ops, each on an absolute path in the Sandbox.
//   - `lock`: the cut's lock of one clone.
//
// `guestStepIO` is the Harness's: each process is a spawn of the guest agent, and each file op is one of the guest agent's safe ops, beneath a root with no link
// in any part (`openat2`, the guest protocol). The lock is in the Harness's memory, one for each
// clone. No `node:fs` and no `node:child_process` here: the Harness touches no path of the Sandbox
// itself.
//
// Everything that comes back is the Sandbox's data: a program's output is bounded (`maxOut`, and a
// bound on stderr), a file read has a `max`, a folder list has a `max`. A step that is stopped (its
// exec's timeout or a kill, `signal`) kills the program that runs, and each later call throws, so
// the step ends where it is, as a killed program does. Its record in the clone then says what to
// repair (ADR-0075).

import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ChildPolicy } from "./children.ts";
import { FileOpError, SpawnerGoneError, SpawnError, SpawnLostError, type Spawner } from "./spawner.ts";

/** What a program of a step answered: its exit code (1 for a signal or a start that failed), its
 * stdout as bytes, its stderr as text, and, when it did not end with 0 by itself, why (`fault`: it
 * did not start, a signal, too much output). */
export type StepResult = { code: number; out: Buffer; err: string; fault?: string };

/** One program to run to its end. */
export type StepRun = {
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Its stdin; else /dev/null. */
  stdin?: string | Buffer;
  /** The most bytes of stdout that the step takes. Past it the program is killed, and the result
   * is a failure that says so. */
  maxOut: number;
  /** The longest time that the program runs. Past it the program is killed, and the result is a
   * failure that says so. */
  timeoutMs?: number;
};

/** A file that a step opened for a read: its size, its count of links, and its bytes. */
export type StepRead = { size: number; links: number; body: Readable };

/** A file that a step writes: `done` settles with the count of bytes, when `body` ended. */
export type StepWrite = { body: Writable; done: Promise<number> };

export interface StepIO {
  /** Where a step makes its own folders: the Sandbox's TMPDIR. */
  readonly tmp: string;
  /** The Sandbox's env that a step reads: PATH, and the trust bundle (`cutEnv`). */
  readonly env: Readonly<Record<string, string | undefined>>;
  run(r: StepRun): Promise<StepResult>;
  /** Whether `path` is there: a `stat`, which follows links. */
  exists(path: string): Promise<boolean>;
  /** The real path of `path`, or undefined when it is not there. */
  realpath(path: string): Promise<string | undefined>;
  /** The size of the regular file at `path` (a link is followed), or undefined when no regular file
   * is there. */
  fileSize(path: string): Promise<number | undefined>;
  /** The text of the regular file `path`, at most `max` bytes, or undefined: not there, not a
   * regular file (a link, a FIFO, a folder), or longer than `max`. */
  readText(path: string, max: number): Promise<string | undefined>;
  /** The names in the folder `path`, at most `max` (more is a throw). [] when it is not there. */
  readdir(path: string, max: number): Promise<string[]>;
  /** Make `path` a new file with `data`: what is at the name goes first. */
  writeFile(path: string, data: string | Buffer, mode?: number): Promise<void>;
  /** Move `from` to `to`. A name at `to` is replaced. */
  rename(from: string, to: string): Promise<void>;
  /** Remove `path` and all that it holds. Nothing when it is not there. A link goes as the link. */
  remove(path: string): Promise<void>;
  /** Remove the folder `path` when it is empty. Nothing else. */
  removeEmpty(path: string): Promise<void>;
  /** Make the folder `path` and each missing folder above it. */
  mkdir(path: string): Promise<void>;
  /** Make a new folder whose path starts with `prefix`, and give its path. */
  mkdtemp(prefix: string): Promise<string>;
  /** Open the regular file `path` for a read, as a stream: no link, no FIFO, no device, no folder,
   * and at most `max` bytes. Rejects for each of these. */
  openRead(path: string, max: number): Promise<StepRead>;
  /** Make `path` a NEW file, and write it as a stream: a name that is there fails. `window`: the
   * most bytes sent ahead of the counts that the guest agent says it wrote. */
  openWrite(path: string, mode?: number, window?: number): StepWrite;
  /** Run `work` under the cut's lock of `clone`: one cut of a clone at a time. The lock goes when
   * `work` settles, never at the stop alone: each wait of a step ends soon after the
   * stop (a program gets SIGKILL, and its exit comes) or within the guest agent's time of one call
   * (`fileOpMs`), and a program of the step that the connection's end cut off is ended by the guest
   * agent before the next connection (`tied`). So a lock that
   * went at the stop could let the next cut run beside the ops of this one that are still open. */
  lock<T>(clone: string, work: () => Promise<T>): Promise<T>;
}

/**
 * Write `piece` on a step's write `w`, and wait while its window is full: until the write has room
 * again, or the write ended. A write that fails (the guest agent's error frame, such as ENOSPC on a
 * full disk, its time, or the end of the connection) is destroyed and never emits "drain", so a
 * wait for "drain" alone never ends, and the step that holds a clone's lock never settles. Throws
 * the write's error when it ended (ADR-0076).
 */
export async function writeInto(w: StepWrite, piece: Buffer): Promise<void> {
  if (!w.body.destroyed && !w.body.write(piece) && !w.body.destroyed) {
    await new Promise<void>((resolve) => {
      const done = (): void => {
        w.body.off("drain", done);
        w.body.off("close", done);
        resolve();
      };
      w.body.once("drain", done);
      w.body.once("close", done);
    });
  }
  if (w.body.destroyed) throw w.body.errored ?? new Error("the write of the step ended before its end");
}

/** The most bytes of a program's stderr that a step keeps: git's words, and the Sandbox's. */
const MAX_ERR = 256 * 1024;

/** A step that was stopped: each call of its seam after the stop throws this. */
export class StepStopped extends Error {
  constructor() {
    super("the step was stopped");
    this.name = "AbortError";
  }
}

/** The cut's locks of a Harness, one for each clone, by the guest agent's spawner (ADR-0075). */
const locks = new WeakMap<Spawner, Map<string, Promise<void>>>();

/**
 * The seam of a step in the Harness (ADR-0076): each program and each file through the guest agent
 * of `children`. `signal` stops the step: the program that runs is killed (its process group, with
 * SIGKILL), and each later call throws {@link StepStopped}.
 */
export function guestStepIO(children: ChildPolicy, opts: { signal?: AbortSignal } = {}): StepIO {
  const spawner = children.spawner;
  const signal = opts.signal;
  const live = (): void => {
    if (signal?.aborted) throw new StepStopped();
  };
  /** A file op's error that says "not there". */
  const gone = (err: unknown): boolean =>
    err instanceof FileOpError && (err.code === "ENOENT" || err.code === "ENOTDIR");
  /** The root and the rest of `path`: its folder, and its last name. */
  const split = (path: string): { root: string; rel: string } => {
    const norm = posix.normalize(path);
    if (!posix.isAbsolute(norm) || norm === "/") throw new FileOpError("EINVAL", `${path} is no path of a step`, path);
    return { root: posix.dirname(norm), rel: posix.basename(norm) };
  };

  const mkdir = async (path: string, depth = 0): Promise<void> => {
    live();
    const { root, rel } = split(path);
    try {
      await spawner.mkdir(root, rel);
    } catch (err) {
      // The root is not there: make it first, a bounded number of levels up.
      if (err instanceof FileOpError && err.code === "ENOENT" && depth < 32 && root !== "/") {
        await mkdir(root, depth + 1);
        live();
        await spawner.mkdir(root, rel);
        return;
      }
      throw err;
    }
  };

  const remove = async (path: string): Promise<void> => {
    live();
    const { root, rel } = split(path);
    try {
      await spawner.remove(root, rel, signal ? { signal } : {});
    } catch (err) {
      live();
      if (!gone(err)) throw err;
    }
  };

  return {
    tmp: children.env.TMPDIR ?? "/tmp",
    env: children.env,
    run: (r) => runGuest(spawner, r, signal),
    exists: async (path) => {
      live();
      try {
        await spawner.stat(path);
        return true;
      } catch (err) {
        if (err instanceof FileOpError) return false;
        throw err;
      }
    },
    fileSize: async (path) => {
      live();
      try {
        const st = await spawner.stat(path);
        return st.kind === "file" ? st.size : undefined;
      } catch (err) {
        if (err instanceof FileOpError) return undefined;
        throw err;
      }
    },
    realpath: async (path) => {
      live();
      try {
        return (await spawner.stat(path)).realpath;
      } catch (err) {
        if (err instanceof FileOpError) return undefined;
        throw err;
      }
    },
    readText: async (path, max) => {
      live();
      const { root, rel } = split(path);
      try {
        return (await spawner.readFile(root, rel, { max, ...(signal ? { signal } : {}) })).data.toString("utf8");
      } catch (err) {
        if (err instanceof FileOpError) return undefined;
        live();
        throw err;
      }
    },
    readdir: async (path, max) => {
      live();
      try {
        return await spawner.readdir(path, { max });
      } catch (err) {
        if (gone(err)) return [];
        throw err;
      }
    },
    writeFile: async (path, data, mode) => {
      await remove(path);
      live();
      const { root, rel } = split(path);
      await spawner.writeFile(root, rel, data, mode !== undefined ? { mode } : {});
    },
    rename: async (from, to) => {
      live();
      const a = posix.normalize(from);
      const b = posix.normalize(to);
      // The root is the folder that holds both: each part below it is opened with no link.
      let root = posix.dirname(a);
      while (root !== "/" && !b.startsWith(`${root}/`)) root = posix.dirname(root);
      if (root === "/") throw new FileOpError("EINVAL", `rename ${from} ${to}: no common folder`, from);
      await spawner.rename(root, posix.relative(root, a), posix.relative(root, b));
    },
    remove,
    removeEmpty: async (path) => {
      live();
      const names = await spawner.readdir(path, { max: 1 }).catch(() => undefined);
      if (names !== undefined && names.length === 0) await remove(path);
    },
    mkdir: (path) => mkdir(path),
    mkdtemp: async (prefix) => {
      const path = `${prefix}${randomBytes(6).toString("hex")}`;
      await mkdir(path);
      return path;
    },
    openRead: async (path, max) => {
      live();
      const { root, rel } = split(path);
      const { opened, body } = spawner.readStream(root, rel, { max });
      const info = await opened;
      return { ...info, body };
    },
    openWrite: (path, mode, window) => {
      live();
      const { root, rel } = split(path);
      return spawner.writeStream(root, rel, {
        ...(mode !== undefined ? { mode } : {}),
        ...(window !== undefined ? { window } : {}),
      });
    },
    lock: async (clone, work) => {
      live();
      let byClone = locks.get(spawner);
      if (byClone === undefined) locks.set(spawner, (byClone = new Map()));
      const before = byClone.get(clone) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => (release = r));
      const tail = before.then(() => mine);
      byClone.set(clone, tail);
      try {
        // A step that is stopped while it waits gives up its turn; the turn after it waits for the
        // one before it all the same (`tail`).
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new StepStopped());
          signal?.addEventListener("abort", onAbort, { once: true });
          before.then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        live();
        return await work();
      } finally {
        release();
        if (byClone.get(clone) === tail) byClone.delete(clone);
      }
    },
  };
}

/** Run one program through the guest agent to its end. */
function runGuest(spawner: Spawner, r: StepRun, signal: AbortSignal | undefined): Promise<StepResult> {
  if (signal?.aborted) return Promise.reject(new StepStopped());
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.env)) if (v !== undefined) env[k] = v;
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    let outLen = 0;
    let err = "";
    let errLen = 0;
    let over = false;
    const proc = spawner.spawn(
      // Tied: when the guest agent's connection ends during the step, the guest agent kills this
      // program's process group and reaps it before it dials again. The step then throws, and its
      // lock of the clone goes (`lock`), but each later op of the clone needs the next connection,
      // so the next step never runs beside this program (ADR-0075, ADR-0076).
      { argv: r.argv, env, cwd: r.cwd, stdin: r.stdin !== undefined, tied: true },
      {
        onStdout: (chunk) => {
          if (over) return;
          if (outLen + chunk.length > r.maxOut) {
            over = true;
            proc.signal("SIGKILL");
            return;
          }
          out.push(chunk);
          outLen += chunk.length;
        },
        onStderr: (chunk) => {
          if (errLen >= MAX_ERR) return;
          const piece = chunk.subarray(0, MAX_ERR - errLen);
          err += piece.toString("utf8");
          errLen += piece.length;
        },
      },
    );
    const onAbort = () => proc.signal("SIGKILL");
    signal?.addEventListener("abort", onAbort, { once: true });
    let late = false;
    const timer =
      r.timeoutMs !== undefined
        ? setTimeout(
            () => {
              late = true;
              proc.signal("SIGKILL");
            },
            Math.max(1, r.timeoutMs),
          )
        : undefined;
    if (r.stdin !== undefined) {
      proc.write(r.stdin);
      proc.end();
    }
    proc.exited.then(
      (exit) => {
        signal?.removeEventListener("abort", onAbort);
        if (timer !== undefined) clearTimeout(timer);
        // Nothing that it started outlives it.
        proc.signal("SIGKILL");
        if (signal?.aborted) return reject(new StepStopped());
        if (late) {
          return resolve({
            code: 1,
            out: Buffer.concat(out, outLen),
            err: err.trim(),
            fault: `${r.argv[0]} did not end within ${r.timeoutMs} ms, and was killed`,
          });
        }
        if (over) {
          return resolve({
            code: 1,
            out: Buffer.alloc(0),
            err: err.trim(),
            fault: `${r.argv[0]} wrote more than ${r.maxOut} bytes, and the step took none of them`,
          });
        }
        resolve({
          code: exit.code ?? 1,
          out: Buffer.concat(out, outLen),
          err: err.trim(),
          ...(exit.code === null
            ? { fault: `${r.argv[0]} ended by ${exit.signal ?? "a cause that is not known"}` }
            : {}),
        });
      },
      (e: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        if (timer !== undefined) clearTimeout(timer);
        if (signal?.aborted) return reject(new StepStopped());
        // Killed at its timeout, and its exit did not come in the spawner's bound: a fault of the
        // step, as for a program that ended late (TH-1).
        if (late && e instanceof SpawnLostError) {
          return resolve({
            code: 1,
            out: Buffer.alloc(0),
            err: err.trim(),
            fault: `${r.argv[0]} did not end within ${r.timeoutMs} ms, and was killed; ${e.message}`,
          });
        }
        // A program that did not start: as `execFile` says it, a failure with the reason.
        if (e instanceof SpawnError) return resolve({ code: 1, out: Buffer.alloc(0), err: "", fault: e.message });
        // The guest agent's connection ended: the step has no answer.
        reject(e instanceof SpawnerGoneError ? e : new Error(String(e)));
      },
    );
  });
}
