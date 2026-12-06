// The seam of jr2's steps for the confined child (`step-io.ts`): the step runs as a program in the
// Sandbox (`node cut.ts <json>`, `node handoff-bundle-main.ts <json>`, `node handoff-land-main.ts
// <json>`), so its files are this process's files, and its programs are this process's children.
// The lock of a clone is a flock on a descriptor that no child inherits (`cut-lock`). This is the
// old design's path, kept as it was; with a guest agent no Node of jr2's is in a Sandbox, and the
// Harness runs each step through `guestStepIO` (ADR-0076).

import { execFile, spawn } from "node:child_process";
import { closeSync, constants, openSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Readable, Writable } from "node:stream";
import type { StepIO, StepResult } from "./step-io.ts";

/** The seam of a step that runs as a program in the Sandbox. `lock`: the program that takes a flock
 * on its stdin. `tmp`: where the step makes its own folders; the default is TMPDIR. */
export function localStepIO(opts: { lock?: readonly string[]; tmp?: string } = {}): StepIO {
  return {
    tmp: opts.tmp ?? tmpdir(),
    env: process.env,
    guest: false,
    run: (r) =>
      new Promise<StepResult>((resolve) => {
        const env: NodeJS.ProcessEnv = { ...r.env };
        const child = execFile(
          r.argv[0]!,
          r.argv.slice(1),
          {
            cwd: r.cwd,
            env,
            encoding: "buffer",
            maxBuffer: r.maxOut,
            ...(r.timeoutMs !== undefined ? { timeout: r.timeoutMs, killSignal: "SIGKILL" as const } : {}),
          },
          (error, stdout, stderr) => {
            const code = error == null ? 0 : typeof error.code === "number" ? error.code : 1;
            resolve({
              code,
              out: stdout,
              err: stderr.toString("utf8").trim(),
              ...(error != null ? { fault: error.message } : {}),
            });
          },
        );
        child.stdin?.on("error", () => {});
        child.stdin?.end(r.stdin ?? "");
      }),
    exists: (path) =>
      stat(path).then(
        () => true,
        () => false,
      ),
    fileSize: async (path) => {
      try {
        const st = await stat(path);
        return st.isFile() ? st.size : undefined;
      } catch {
        return undefined;
      }
    },
    realpath: async (path) => {
      try {
        return realpathSync(path);
      } catch {
        return undefined;
      }
    },
    readText: (path, max) =>
      readFile(path).then(
        (b) => (b.length > max ? undefined : b.toString("utf8")),
        () => undefined,
      ),
    readdir: (path, max) =>
      readdir(path).then(
        (names) => {
          if (names.length > max) throw new Error(`${path} holds more than ${max} names`);
          return names.sort();
        },
        () => [] as string[],
      ),
    writeFile: (path, data, mode) => writeFile(path, data, mode !== undefined ? { mode } : {}),
    rename: (from, to) => rename(from, to),
    remove: (path) => rm(path, { recursive: true, force: true }),
    removeEmpty: (path) => rmdir(path).catch(() => {}),
    mkdir: (path) => mkdir(path, { recursive: true }).then(() => {}),
    mkdtemp: (prefix) => mkdtemp(prefix),
    openRead: async (path, max) => {
      const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = await fh.stat();
        if (!st.isFile()) throw Object.assign(new Error(`${path} is not a regular file`), { code: "ENOTREG" });
        if (st.size > max) throw Object.assign(new Error(`${path} is longer than ${max} bytes`), { code: "ETOOLARGE" });
        if (st.size === 0) {
          await fh.close();
          return { size: 0, links: st.nlink, body: Readable.from([]) };
        }
        const body = fh.createReadStream({ start: 0, end: st.size - 1, autoClose: true });
        return { size: st.size, links: st.nlink, body };
      } catch (err) {
        await fh.close();
        throw err;
      }
    },
    openWrite: (path, mode) => {
      let fh: Awaited<ReturnType<typeof open>> | undefined;
      let bytes = 0;
      let resolveDone!: (n: number) => void;
      let rejectDone!: (e: Error) => void;
      const done = new Promise<number>((res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      });
      done.catch(() => {});
      const body = new Writable({
        construct: (cb) =>
          void open(
            path,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            mode ?? 0o666,
          )
            .then((h) => {
              fh = h;
              cb();
            })
            .catch((e: Error) => {
              rejectDone(e);
              cb(e);
            }),
        write: (chunk: Buffer, _enc, cb) =>
          void fh!.write(chunk).then(
            () => {
              bytes += chunk.length;
              cb();
            },
            (e: Error) => cb(e),
          ),
        final: (cb) =>
          void fh!.close().then(
            () => {
              resolveDone(bytes);
              cb();
            },
            (e: Error) => cb(e),
          ),
        destroy: (err, cb) => {
          const made = fh;
          fh = undefined;
          void (async () => {
            if (made !== undefined) {
              await made.close().catch(() => {});
              if (err) await rm(path, { force: true }).catch(() => {});
            }
            if (err) rejectDone(err);
            cb(err);
          })();
        },
      });
      body.on("error", () => {});
      return { body, done };
    },
    lock: (clone, work) => locked(clone, opts.lock ?? ["/opt/jr2/bin/cut-lock"], work),
  };
}

/** The flock of one clone. The descriptor is this process's alone (O_CLOEXEC): the helper gets it as
 * stdin, takes the lock on the open file, and exits. The lock stays with the open file, and git, run
 * after, inherits nothing. It frees when this process ends, however it ends. */
async function locked<T>(clone: string, lock: readonly string[], work: () => Promise<T>): Promise<T> {
  const fd = openSync(`${clone}/.git/jr2-cut.lock`, "a");
  try {
    await new Promise<void>((resolve, reject) => {
      const [program, ...args] = lock;
      const child = spawn(program!, args, { stdio: [fd, "ignore", "inherit"] });
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`the cut's lock program exited ${code}`))));
    });
    return await work();
  } finally {
    closeSync(fd);
  }
}
