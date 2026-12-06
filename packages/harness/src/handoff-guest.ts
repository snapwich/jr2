// The steps of a Handoff in the Harness, with a guest agent (ADR-0076, ADR-0080): the bundle step of
// the source Harness and the land of the child's Harness. No Node of jr2's is in a Sandbox, so the
// code of each step runs here, and only its git commands and file ops run in the Sandbox, through
// the guest agent (`guestStepIO`). With the confined child the same steps are programs in the
// Sandbox (`handoff-bundle-main.ts`, `handoff-land-main.ts`).
//
// The bundle step (`bundleGuest`):
//
//   1. A git folder of its own in the Sandbox's TMPDIR: no config, no hook, no ref but one, and the
//      clone's objects through its alternates. Its git runs with a cleared env and the cut's pinned
//      config (`CLEAN`), as the program's did.
//   2. The negatives, the empty range (`nothing`), the bundle, and the Git LFS pointers of the range,
//      as the program's steps 2 to 5.
//   3. Each file is read with the guest agent's stream read (ADR-0076): only a regular file with no
//      link in its path, and no open waits at a FIFO. No program copies a file. The Harness counts
//      each byte against what the header said and against the bound, and writes each frame in its
//      own words: `data` frames of at most 64 KiB, at the end of the part, or after one second.
//   4. The deadline counts the step's own time. The clock stops while the reader is behind and the
//      step is paused, and the paused step reads nothing more from the guest agent (its credit
//      stops). At the deadline the git that runs is killed with its process group, the read is
//      cancelled, and the stream ends `refused`.
//   5. The step's folder goes before its last frame. A folder that a step of this Harness left (a
//      kill) is removed at the next step; this Harness knows its own live steps.
//
// The land (`landGuest`): the body is parsed as it comes (`LandParser`), and each part is written
// into `<id>.part` with the guest agent's stream write: the guest agent says each count of bytes
// that it wrote, and the Harness sends at most a window (4 MiB) ahead of it. At the end frame the
// Harness has `<id>` removed and `<id>.part` renamed to `<id>`, so the cut finds all the files or
// none.

import { join } from "node:path";
import type { ChildPolicy } from "./children.ts";
import { CLEAN, stepProbe } from "./cut.ts";
import { findImageGit, type ImageGit } from "./repo-network.ts";
import { LandFault, LandParser } from "./handoff-form.ts";
import { HANDOFF_LAND_DIR, landedFolder } from "./handoff-land-main.ts";
import { pointersOfRange, rangeOf, type GitBytes } from "./lfs-pointer.ts";
import { FileOpError, SpawnerGoneError, TOO_LARGE, type Spawner } from "./spawner.ts";
import { guestStepIO, StepStopped, type StepIO, type StepRead, type StepWrite } from "./step-io.ts";
import type { HandoffFrame } from "./wire.ts";

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The name of a bundle step's own folder starts with this. */
const PREFIX = "jr2-handoff-";
/** The one ref of the step's git folder, and so of the bundle. */
const REF = "refs/heads/handoff";
/** The most bytes of one `data` frame, and how long bytes that fill no frame wait for more. */
const DATA_FRAME = 64 * 1024;
const DATA_WAIT_MS = 1000;
/** The most bytes of one git command's stdout that the step takes: the Sandbox's data. */
const MAX_GIT_OUT = 64 << 20;

/** The step's folders that live now, by the guest agent's spawner: each other folder of the prefix
 * in the TMPDIR is one that a stopped step left. */
const liveSteps = new WeakMap<Spawner, Set<string>>();

class Refused extends Error {}

export type BundleGuestOptions = {
  workRoot: string;
  maxBytes: number;
  maxObjects: number;
  deadlineMs: number;
  highWaterMark?: number;
  /** The image's git and the PATH of the step's git: a seam of the tests (a git that fails, hangs
   * or plants a file). Default: `findImageGit` in the Sandbox (ADR-0037). */
  git?: ImageGit;
};

const line = (f: HandoffFrame): Uint8Array => Buffer.from(`${JSON.stringify(f)}\n`);

/** git's last line, bounded: an Agent's file names can be in it. */
const said = (r: GitBytes): string => (r.err.split("\n").at(-1) ?? "").slice(0, 300);

/**
 * The bundle step of `req` in the Harness, through the guest agent of `children`, as a stream of
 * frames. The stream always ends with one terminal frame (`end`, `nothing`, `refused` or
 * `unknown`) and never errors.
 */
export function bundleGuest(
  children: ChildPolicy,
  req: { path: string; head: string },
  opts: BundleGuestOptions,
): ReadableStream<Uint8Array> {
  const stop = new AbortController();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let done = false;
  let sent = false;
  // The deadline's clock: the step's time that is left, and when the clock last started.
  let left = opts.deadlineMs;
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let paused = false;
  let resume: (() => void) | undefined;
  let pending: Buffer[] = [];
  let pendingLen = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let reading: StepRead | undefined;

  const finish = (f: HandoffFrame): void => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    if (flushTimer) clearTimeout(flushTimer);
    // Nothing of the step outlives its answer: the git that runs and the read that is open go.
    stop.abort();
    reading?.body.destroy();
    resume?.();
    try {
      ctrl.enqueue(line(f));
      ctrl.close();
    } catch {
      // The reader cancelled.
    }
  };
  const refuse = (why: string) => finish({ refused: why.slice(0, 1024) });

  const runClock = (): void => {
    since = Date.now();
    timer = setTimeout(() => refuse(`the bundle step passed its deadline of ${opts.deadlineMs / 1000} s`), left);
    timer.unref?.();
  };
  const stopClock = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    left = Math.max(0, left - (Date.now() - since));
  };

  const push = (bytes: Uint8Array): void => {
    if (done) return;
    sent = true;
    ctrl.enqueue(bytes);
    if (!paused && (ctrl.desiredSize ?? 1) <= 0) {
      paused = true;
      stopClock();
    }
  };
  /** Wait while the reader is behind: the step reads nothing more from the guest agent then. */
  const held = async (): Promise<void> => {
    while (paused && !done) await new Promise<void>((r) => (resume = r));
    if (done) throw new StepStopped();
  };

  const flush = (): void => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    if (done || pendingLen === 0) return;
    const bytes = Buffer.concat(pending, pendingLen);
    pending = [];
    pendingLen = 0;
    push(line({ data: bytes.length }));
    push(new Uint8Array(bytes));
  };

  /** Send exactly `size` bytes of `file` in `data` frames. A file that is shorter, or that is no
   * longer the file, is refused: the header promised its bytes. */
  const pour = async (file: StepRead, size: number): Promise<void> => {
    reading = file;
    let got = 0;
    try {
      for await (const chunk of file.body as AsyncIterable<Buffer>) {
        await held();
        const take = chunk.subarray(0, Math.min(chunk.length, size - got));
        got += take.length;
        pending.push(take);
        pendingLen += take.length;
        if (got === size || pendingLen >= DATA_FRAME) flush();
        else flushTimer ??= setTimeout(flush, DATA_WAIT_MS);
        if (got === size) break;
      }
    } finally {
      file.body.destroy();
      reading = undefined;
    }
    if (got !== size)
      throw new Refused(`a file of the Handoff became shorter while the step read it (${got} of ${size} bytes)`);
  };

  const step = async (): Promise<HandoffFrame> => {
    if (!COMMIT.test(req.head)) throw new Refused(`a Handoff's commit is a full commit id, not ${req.head}`);
    const io = guestStepIO(children, { signal: stop.signal });
    const slot = req.path.slice(opts.workRoot.length + 1).split("/")[0]!;
    const clone = `${opts.workRoot}/${slot}/default`;
    let live = liveSteps.get(children.spawner);
    if (live === undefined) liveSteps.set(children.spawner, (live = new Set()));
    // The folders that a stopped step of this Harness left. A TMPDIR past the bound is not swept.
    for (const name of await io.readdir(io.tmp, 100_000).catch(() => [] as string[])) {
      const path = join(io.tmp, name);
      if (name.startsWith(PREFIX) && !live.has(path)) await io.remove(path).catch(() => {});
    }
    const dir = await io.mkdtemp(join(io.tmp, PREFIX));
    live.add(dir);
    try {
      return await bundleIn(io, dir, clone);
    } finally {
      live.delete(dir);
      if (!stop.signal.aborted) await io.remove(dir).catch(() => {});
    }
  };

  const bundleIn = async (io: StepIO, dir: string, clone: string): Promise<HandoffFrame> => {
    // The image's git by its absolute path, and a PATH that jr2 fixes: no folder that an Agent can
    // write chooses the program of the bundle (ADR-0037, ADR-0053).
    const image = opts.git ?? (await findImageGit(stepProbe(io)));
    const env = {
      PATH: image.path,
      HOME: dir,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const git = async (args: readonly string[], stdin?: string): Promise<GitBytes> => {
      const r = await io.run({
        argv: [image.git, ...CLEAN, ...args],
        cwd: "/",
        env,
        stdin: stdin ?? "",
        maxOut: MAX_GIT_OUT,
      });
      return { code: r.code, out: r.out, err: r.err || (r.code !== 0 ? (r.fault ?? "") : "") };
    };
    const own = join(dir, "git");
    const format = req.head.length === 64 ? "sha256" : "sha1";
    const made = await git(["init", "-q", "--bare", "--template=", `--object-format=${format}`, own]);
    if (made.code !== 0) throw new Error(`the bundle step's git folder could not be made: ${said(made)}`);
    await io.writeFile(join(own, "objects/info/alternates"), `${clone}/.git/objects\n`);
    const at = (args: readonly string[], stdin?: string) => git(["--git-dir", own, ...args], stdin);

    if ((await at(["cat-file", "-t", req.head])).out.toString().trim() !== "commit") {
      throw new Refused(`the parent's clone does not hold the commit ${req.head}`);
    }
    const refs = await git([
      "--git-dir",
      `${clone}/.git`,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/remotes/origin/",
    ]);
    if (refs.code !== 0)
      throw new Refused(`the parent's clone's remote-tracking refs could not be read: ${said(refs)}`);
    const named = [
      ...new Set(
        refs.out
          .toString()
          .split("\n")
          .filter((l) => COMMIT.test(l)),
      ),
    ];
    const peeled = await at(
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      named.map((s) => `${s}^{commit}\n`).join(""),
    );
    if (peeled.code !== 0) {
      throw new Refused(`the parent's clone's remote-tracking refs could not be read: ${said(peeled)}`);
    }
    const negatives = [
      ...new Set(
        peeled.out
          .toString()
          .split("\n")
          .map((l) => l.split(" "))
          .filter(([sha, type]) => type === "commit" && COMMIT.test(sha ?? ""))
          .map(([sha]) => sha!),
      ),
    ];
    const range = (tip: string) => rangeOf(tip, negatives);
    const first = await at(["rev-list", "-n", "1", "--stdin"], range(req.head));
    if (first.code !== 0) throw new Refused(`the commits of ${req.head} could not be listed: ${said(first)}`);
    if (first.out.toString().trim() === "") return { nothing: true };

    const ref = await at(["update-ref", REF, req.head]);
    if (ref.code !== 0) throw new Refused(`the ref of ${req.head} could not be set: ${said(ref)}`);
    const file = join(dir, "handoff.bundle");
    const bundled = await at(["bundle", "create", "-q", file, "--stdin"], range(REF));
    if (bundled.code !== 0) throw new Refused(`git did not write the bundle of ${req.head}: ${said(bundled)}`);

    // The Git LFS objects: the pointers among the range's small blobs, which the clone's store holds
    // as a regular file of the pointer's size. A link, a FIFO or another size is left out, and the
    // child asks the node cache for it.
    const pointers = await pointersOfRange(at, range(req.head)).catch((err: Error) => {
      throw new Refused(`the Handoff of ${req.head}: ${err.message}`);
    });
    const store = `${clone}/.git/lfs/objects`;
    const objectPath = (oid: string) => join(store, oid.slice(0, 2), oid.slice(2, 4), oid);
    const lfs: { oid: string; size: number }[] = [];
    for (const [oid, size] of [...pointers].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const held = await openOrNone(io, objectPath(oid), size);
      if (held === undefined) continue;
      held.body.destroy();
      if (held.size !== size) continue;
      lfs.push({ oid, size });
      // The count goes past the bound at most by one: the rest is not read.
      if (lfs.length > opts.maxObjects) break;
    }

    let bundle: StepRead;
    try {
      bundle = await io.openRead(file, opts.maxBytes);
    } catch (err) {
      if (err instanceof FileOpError && err.code === TOO_LARGE) {
        throw new Refused(`the Handoff's bundle is more than the bound of ${opts.maxBytes} bytes`);
      }
      if (err instanceof FileOpError) throw new Refused("the bundle is not a regular file");
      throw err;
    }
    // The step's folder goes now, while the bundle is open: a step that a cancel stops leaves no
    // bundle in the Sandbox's TMPDIR.
    await io.remove(dir).catch(() => {});
    try {
      if (lfs.length > opts.maxObjects) {
        throw new Refused(
          `the Handoff's files hold ${lfs.length} Git LFS objects, more than the bound of ${opts.maxObjects}`,
        );
      }
      const total = lfs.reduce((n, o) => n + o.size, bundle.size);
      if (total > opts.maxBytes) {
        throw new Refused(
          `the Handoff's files are ${total} bytes (the bundle and ${lfs.length} Git LFS objects), more than the bound of ${opts.maxBytes} bytes`,
        );
      }
      push(line({ bundle: bundle.size }));
      await pour(bundle, bundle.size);
    } finally {
      bundle.body.destroy();
    }
    for (const { oid, size } of lfs) {
      // Opened again: a file that is no longer a regular file of that size is left out, before its header.
      const held = await openOrNone(io, objectPath(oid), size);
      if (held === undefined) continue;
      if (held.size !== size) {
        held.body.destroy();
        continue;
      }
      push(line({ lfs: oid, size }));
      await pour(held, size);
    }
    return { end: true };
  };

  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        ctrl = c;
        runClock();
        step().then(
          (f) => {
            flush();
            finish(f);
          },
          (err: unknown) => {
            if (done) return;
            if (err instanceof Refused) return refuse(err.message);
            // The guest agent's connection ended: the parent's files did not cause it.
            if (err instanceof SpawnerGoneError) {
              return finish({
                unknown: sent
                  ? `the guest agent's connection ended during the bundle step: ${err.message}`
                  : `the bundle step did not run: ${err.message}`,
              });
            }
            const why = err instanceof Error ? err.message : String(err);
            refuse(`the bundle step failed: ${why}`);
          },
        );
      },
      pull() {
        if (paused && !done) {
          paused = false;
          runClock();
          const r = resume;
          resume = undefined;
          r?.();
        }
      },
      cancel() {
        done = true;
        if (timer) clearTimeout(timer);
        if (flushTimer) clearTimeout(flushTimer);
        stop.abort();
        reading?.body.destroy();
        resume?.();
      },
    },
    { highWaterMark: opts.highWaterMark ?? 1 << 20, size: (c) => c.byteLength },
  );
}

/** The regular file `path` of at most `max` bytes, open for a read, or undefined: a link, a FIFO, a
 * device, a folder, a longer file, or none. The connection's end and a stop are thrown. */
async function openOrNone(io: StepIO, path: string, max: number): Promise<StepRead | undefined> {
  try {
    return await io.openRead(path, max);
  } catch (err) {
    if (err instanceof FileOpError) return undefined;
    throw err;
  }
}

// --- The land ---------------------------------------------------------------------------------------

/** What a land of the child's Harness gives back. */
export type GuestLanding = { landed: true } | { fault: string };

/** A land's place in its id's lane (`handoff-land.ts`): `onStop` is called when a newer body, a
 * settle of the id, or the land's time stops it. */
export type GuestLane = { stopped?: string; onStop?: (why: string) => void };

/**
 * Land `body` for the cut whose Effect id is `id`, through the guest agent of `children`, into
 * `<workRoot>/.jr2/handoffs/<id>`. A fault keeps nothing of this land's part: the write that is open
 * is cancelled (the guest agent removes its file), and the caller removes `<id>.part` and `<id>`.
 */
export async function landGuest(
  children: ChildPolicy,
  id: string,
  body: ReadableStream<Uint8Array>,
  workRoot: string,
  lane: GuestLane,
  opts: { window: number; maxBytes?: number; maxObjects?: number; timeMs: number },
): Promise<GuestLanding> {
  const io = guestStepIO(children);
  const root = join(workRoot, HANDOFF_LAND_DIR);
  const part = join(root, `${id}.part`);
  const reader = body.getReader();
  let fault: string | undefined;
  let wake: (() => void) | undefined;
  const nudge = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  let writing: { write: StepWrite; size: number } | undefined;
  lane.onStop = (why) => {
    fault ??= why;
    writing?.write.body.destroy();
    void reader.cancel().catch(() => {});
    nudge();
  };
  const late = setTimeout(
    () => lane.onStop?.(`the land passed its time of ${Math.round(opts.timeMs / 1000)} s`),
    opts.timeMs,
  );
  // A body that breaks while the land waits for the guest agent (the Orchestrator ended the carry)
  // ends the wait.
  let broke: string | undefined;
  reader.closed.catch((err: unknown) => {
    broke ??= `the body broke: ${err instanceof Error ? err.message : String(err)}`;
    nudge();
  });
  /** Throw the fault that stopped the land, if one did. */
  const live = (): void => {
    if (fault !== undefined) throw new LandFault(fault);
    if (broke !== undefined) throw new LandFault(broke);
  };
  const parser = new LandParser(
    {
      open: async (name, size) => {
        live();
        writing = { write: io.openWrite(join(part, name), 0o640, opts.window), size };
      },
      write: async (bytes) => {
        live();
        const w = writing!.write;
        if (w.body.write(bytes)) return;
        // The window is full: wait until the guest agent says that it wrote more, the write fails,
        // or the land is stopped.
        await new Promise<void>((resolve) => {
          const done = () => {
            w.body.off("drain", done);
            w.body.off("close", done);
            resolve();
          };
          w.body.once("drain", done);
          w.body.once("close", done);
          wake = done;
        });
        live();
        if (w.body.destroyed) await w.done;
      },
      close: async () => {
        live();
        const w = writing!;
        w.write.body.end();
        const bytes = await w.write.done;
        writing = undefined;
        if (bytes !== w.size) throw new LandFault(`the guest agent wrote ${bytes} bytes of a part of ${w.size}`);
      },
    },
    {
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      ...(opts.maxObjects !== undefined ? { maxObjects: opts.maxObjects } : {}),
    },
  );
  try {
    live();
    await io.mkdir(root);
    await io.remove(part);
    await io.mkdir(join(part, "lfs"));
    for (;;) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (err) {
        live();
        throw new LandFault(`the body broke: ${err instanceof Error ? err.message : String(err)}`);
      }
      live();
      if (next.done) break;
      await parser.feed(Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength));
    }
    await parser.end();
    live();
    await io.remove(landedFolder(workRoot, id));
    live();
    await io.rename(part, landedFolder(workRoot, id));
    return { landed: true };
  } catch (err) {
    writing?.write.body.destroy();
    await reader.cancel().catch(() => {});
    if (fault !== undefined) return { fault };
    if (err instanceof LandFault) return { fault: err.message };
    return { fault: `the land through the guest agent failed: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(late);
    lane.onStop = undefined;
  }
}

/** Remove the landed folder of `id` and its part folder, through the guest agent's safe remove. Best
 * effort: a Sandbox whose guest agent is gone takes the files with it. */
export async function removeLandedGuest(children: ChildPolicy, id: string, workRoot: string): Promise<void> {
  const io = guestStepIO(children);
  const folder = landedFolder(workRoot, id);
  for (const path of [folder, `${folder}.part`]) await io.remove(path).catch(() => {});
}
