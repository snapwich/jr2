// The client of the guest protocol (ADR-0076, ADR-0084): how the Harness of a Custodian starts each process
// that a model drives, and does each file tool's I/O, in the Sandbox. The guest agent of the Sandbox
// (`jr2-guest`) serves the guest protocol on one TLS connection that it opened to the Harness
// (`guest-listener.ts`, ADR-0058). Every process that it starts is in the Sandbox, which the
// Harness is not in.
//
// A frame is one JSON object on one line, bytes in base64 (the package comment of
// `effector/internal/spawner` is the protocol). Each frame that the guest agent sends is DATA OF
// THE SANDBOX. The client checks each one against what it asked: a frame that is not JSON, names no
// call that is open, or has a wrong field ends that channel. Each open call then fails with a clear
// error, and the client waits for the guest agent's next connection. A process that the guest
// agent started runs on. Nothing that a frame holds can stop the Harness or put the client out of
// step.
//
// What the client sends is what the Sandbox may hold: argv, cwd, the domain's env (`children.ts`),
// and a file's bytes. It sends nothing else.
//
// The channel is a seam (`SpawnerTransport`): the guest agent's connection, or a test's fake. The
// transport also bounds what the Sandbox can make the Harness hold (`maxFrame`, and the queue of
// `guest-listener.ts`): the Harness's container is small, and every byte that the guest agent sends
// is data of the Sandbox. There each `read` has a `max` (`maxRead`), so a file too large for one
// frame is a clear error and not a dead connection, and each file op has a time (`fileOpMs`): a
// guest agent that does not answer fails that call, and the connection ends, because the two sides
// no longer agree on what is open.
//
// The safe file ops (ADR-0076) name a root and a path beneath it, and the serving side opens the
// path with openat2 beneath the root: no link, no `..`, no other mount (the contract's words). A
// stream read is a CREDIT WINDOW: the client gives credit as its reader takes the bytes, and a part
// beyond the credit, or beyond the read's `max`, is a broken contract. A stream write sends only a
// window ahead of the counts of bytes that the serving side says it wrote.
//
// The guest agent also sends events, frames with no id that answer no call: its memory kills
// (ADR-0061) and its guard's running peak (`memory-peak`, ADR-0087). A transport whose client takes
// them (`onEvent`) gives each one to it, which checks it; with no `onEvent` a frame with no id
// breaks the channel.

import { logLine } from "./log-line.ts";
import { constants as bufferConstants } from "node:buffer";
import { Readable, Writable } from "node:stream";

/** How a spawned process ended: its own exit, never a code that it did not give. */
export type SpawnExit = { code: number | null; signal: NodeJS.Signals | null };

/** A process that did not start (no such program, a cwd it cannot enter): the errno, in Node's
 * words for a failed spawn (`spawn <file> ENOENT`). */
export class SpawnError extends Error {
  readonly code: string;
  readonly syscall: string;
  readonly path: string;
  readonly detail: string;
  constructor(file: string, code: string, detail: string) {
    super(`spawn ${file} ${code}`);
    this.code = code;
    this.syscall = `spawn ${file}`;
    this.path = file;
    this.detail = detail;
  }
}

/** A file op that failed: the errno, and the spawner's own words (Go's `<op> <path>: <text>`). */
export class FileOpError extends Error {
  readonly code: string;
  /** The system call that failed, by the spawner's words: `open`, `read`, `write`, `mkdir`, `stat`. */
  readonly syscall: string;
  /** The path the failed system call named, by the spawner's words, else the op's path. */
  readonly path: string;
  constructor(code: string, message: string, opPath: string) {
    super(message);
    this.code = code;
    const said = /^(\w+) (.*): [^:]*$/s.exec(message);
    this.syscall = said?.[1] ?? "open";
    this.path = said?.[2] ?? opPath;
  }
}

/**
 * Whether `path` is there for the domain (ADR-0084): a `stat` there, which follows links as
 * `existsSync` does. A failed stat is "not there"; a spawner that ended before it answered is thrown,
 * because it says nothing about the path.
 */
export async function thereIn(files: Pick<FileOps, "stat">, path: string): Promise<boolean> {
  try {
    await files.stat(path);
    return true;
  } catch (err) {
    if (err instanceof FileOpError) return false;
    throw err;
  }
}

/** The spawner ended while a call was open: the call has no answer. A process that it started
 * may still run. */
export class SpawnerGoneError extends Error {
  readonly code = "ESPAWNER";
}

/**
 * How long the Harness waits for a spawn's `exit` after it sent SIGKILL. The guest agent sends
 * `exit` only when the process ended AND its pipes were quiet for a short grace, so a process outside
 * the killed group that holds the pipe and writes into it (a child that called `setsid`, or Workspace
 * code that opened `/proc/<pid>/fd/1`) keeps `exit` away for as long as it writes (TH-1). The kill of
 * a group takes milliseconds; this bound is far above that, and short enough that a Turn, a tool call
 * or a step that killed its process ends.
 */
export const EXIT_AFTER_KILL_MS = 5_000;

/** A spawn that the Harness killed, whose `exit` did not come in `EXIT_AFTER_KILL_MS`: the Harness
 * reads none of its output now (`exited` rejects with this). The connection stays, and the other
 * calls on it go on. */
export class SpawnLostError extends SpawnerGoneError {}

/** The code of a `read` whose file is longer than its `max`: no errno has it (the spawner's
 * contract). The Harness words its message itself. */
export const TOO_LARGE = "ETOOLARGE";

/** What an `lstat` answers. It does not follow a link: a link is the kind `link`, with the text
 * that it holds as `target`. */
export type LstatAnswer = {
  kind: "file" | "directory" | "link" | "other";
  size: number;
  mtimeMs: number;
  target?: string;
};

/** What a stream read says first: the file's size and its count of links (ADR-0076). A file with
 * more than one link is the caller's to judge. */
export type StreamOpened = { size: number; links: number };

/** A stream read of one file (`Spawner.readStream`). */
export interface ReadStream {
  /** The first answer. Rejects with `FileOpError` (a refusal, in words) or `SpawnerGoneError`. */
  readonly opened: Promise<StreamOpened>;
  /** The bytes. It ends after the last part, or is destroyed with the error. Destroy it to cancel. */
  readonly body: Readable;
}

/** The most bytes of one data frame of a stream read (the contract's). */
export const STREAM_PART = 64 * 1024;
/** The default credit window of a stream read, and the default window of a stream write. */
export const STREAM_WINDOW = 1024 * 1024;
/** The most bytes of one chunk of a stream write that the client sends. The contract takes 1 MiB. */
const WRITE_CHUNK = 256 * 1024;
/** The most names that one call of a remove takes (the contract's `max`): a short time on any
 * disk, far inside `fileOpMs`. */
export const REMOVE_BATCH = 2048;
/** The most calls of one remove: 2048 × 16384 is 32 Mi names. A Sandbox that makes names faster
 * than they go gets a refusal at that point, not a loop with no end. */
const MAX_REMOVE_CALLS = 16384;
/** The most chunks of a stream write that the client sends ahead of the counts: half of the 64 that
 * the serving side takes (the contract). */
const WRITE_CHUNKS_AHEAD = 32;

/** What a `stat` answers. It follows links. */
export type StatAnswer = {
  kind: "file" | "directory" | "other";
  size: number;
  mtimeMs: number;
  realpath: string;
};

/** The file ops, done in the domain: the file tools' I/O, and each path of the Agent's that the
 * Harness reads, lists or removes (the sync's git dirs and its bundle). */
export type FileOps = {
  /** The file's bytes. With `max`, a file longer than `max` bytes fails with the code `TOO_LARGE`
   * and reads nothing more. On the guest agent's connection a read with no `max` has the
   * transport's (`maxRead`). */
  read(path: string, opts?: { max?: number }): Promise<Buffer>;
  write(path: string, data: Buffer | string): Promise<void>;
  stat(path: string): Promise<StatAnswer>;
  /** The names in a folder, sorted. */
  readdir(path: string): Promise<string[]>;
  /** Remove one name: never a folder, never what a link names. */
  unlink(path: string): Promise<void>;
};

/** One process to start: its whole argv (argv[0] found on `env.PATH`), its whole env, its cwd. */
export type SpawnRequest = {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  /** A pipe for its stdin; else /dev/null. */
  stdin?: boolean;
  /** The child's `oom_score_adj`, which the spawner writes itself after the start (ADR-0061): 1000
   * makes it the kernel's first choice at the memory limit. The Harness never writes a
   * `/proc/<pid>` path for a pid that a frame gave it (ADR-0084). -1000 to 1000. */
  oomScoreAdj?: number;
  /** The process group ends with the connection: the guest agent kills it (SIGKILL) and reaps its
   * process before it dials again (the contract's `tied`). A step's git (step-io.ts) is tied, so
   * no git of a step runs on beside the next step of its clone (ADR-0075, ADR-0076). */
  tied?: boolean;
  /** The process is a guest harness's own (ADR-0086, ADR-0061): the guest agent's memory guard spares
   * it, and kills its descendants and each other process of the Agents as before; it kills the process too
   * when the memory stays at or above its line after the others are killed. */
  guestHarness?: boolean;
};

/** A started process. Its output comes to the handlers; `exited` settles once, last. */
export interface Spawned {
  /** Its pid, once `started`. It leads its own process group. Rejects as `exited` does when it
   * never started. */
  readonly started: Promise<number>;
  /** Its exit. Rejects with `SpawnError` (it did not start) or `SpawnerGoneError`. */
  readonly exited: Promise<SpawnExit>;
  /** Bytes to its stdin (a spawn with `stdin: true`). */
  write(data: Buffer | string): void;
  /** Close its stdin. */
  end(): void;
  /** A signal to its whole process group. Nothing when the group has ended. */
  signal(signal: NodeJS.Signals): void;
  /** Stop reading its output until `resume`: its pipes or its terminal fill, and its writes block.
   * The output that the spawner read before the pause still comes. Nothing for a spawn that ended. */
  pause(): void;
  /** Read its output again after `pause`. */
  resume(): void;
}

export type SpawnHandlers = {
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
};

/** Where a channel puts what it reads, and says once that it ended. */
export type ChannelSink = {
  data(chunk: Buffer): void;
  ended(why: string): void;
};

/** One channel to a spawner: one connection of the guest agent. */
export interface SpawnerChannel {
  /** Send one frame's text. False when the channel cannot take it. */
  write(text: string): boolean;
  /** Hold the event loop open while a call is open on the channel, and only then. */
  hold(held: boolean): void;
  /** The channel broke the contract: end it now. */
  kill(): void;
  /** No more calls come: end the channel. What the spawner started runs on. */
  end(): void;
}

/** How the client gets a channel, and gets a new one after a channel ends. */
export interface SpawnerTransport {
  /** A new channel. It gives each chunk that it reads to `sink.data`, and calls `sink.ended` once. */
  open(sink: ChannelSink): SpawnerChannel;
  /** What comes after a channel ended, for the log: "the next connection of the guest agent is
   * waited for (ADR-0084)". */
  restartWords(): string;
  /** The Harness drains: a channel that waits for a connection ends, and no new connection is taken.
   * The live channel goes on. */
  drain?(): void;
  /** Free what the transport holds, at the client's close. */
  close?(): void;
  /** The longest frame that the client reads on this transport. Default: the longest string that
   * V8 holds. A longer frame ends the channel. */
  readonly maxFrame?: number;
  /** The `max` of a `read` that names none. Default: none. */
  readonly maxRead?: number;
  /** How long a file op may wait for its answer: then it fails, and the channel ends. Default: no
   * limit. A spawn has none on any transport: a process runs as long as it runs. */
  readonly fileOpMs?: number;
  /** Resolves when the transport has its first connection, with no time limit. A start that waits
   * for it sends its first call only then, so the call's `fileOpMs` measures an answer, not the
   * wait for the far side to start. Omitted: the transport is connected at once. */
  connected?(): Promise<void>;
}

export type SpawnerOptions = {
  /** The channel: the guest agent's connection (`GuestTransport`), or a test's fake. */
  transport: SpawnerTransport;
  /** Where the client says what went wrong. Default: `console.error`. */
  log?: (line: string) => void;
  /** Takes each event: a frame with no id whose op is `memory-kill` or `memory-peak` (the guest
   * agent's, ADR-0061, ADR-0087).
   * It gives why the event is wrong, which breaks the channel, or undefined. Omitted, an event
   * breaks the channel, as any frame with no id does. */
  onEvent?: (frame: Record<string, unknown>) => string | undefined;
};

/** The longest frame the client reads: the longest string that V8 holds. A longer one ends the spawner. */
const MAX_FRAME = bufferConstants.MAX_STRING_LENGTH;

/** The char codes of the base64 alphabet (RFC 4648 §4), with no `=`. */
const BASE64_CHARS = (() => {
  const chars = new Uint8Array(128);
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/") chars[c.charCodeAt(0)] = 1;
  return chars;
})();

/** True when `s` is base64 with its padding (RFC 4648 §4): its length a multiple of 4, and `=` only
 * as the last one or two chars. One pass over `s`, with no regular expression: a frame's data is as
 * long as a read's max, and a backtracking match of a long string overflows the stack. */
export function isBase64(s: string): boolean {
  if (s.length % 4 !== 0) return false;
  let end = s.length;
  if (end > 0 && s.charCodeAt(end - 1) === 0x3d) end--;
  if (end > 0 && s.length - end === 1 && s.charCodeAt(end - 1) === 0x3d) end--;
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || BASE64_CHARS[c] === 0) return false;
  }
  return true;
}

const ERRNO = /^E[A-Z0-9]{1,20}$/;
const SIGNAL = /^SIG[A-Z0-9]{1,10}$/;

type SpawnCall = {
  kind: "spawn";
  file: string;
  state: "starting" | "running";
  handlers: SpawnHandlers;
  proc: SpawnedProcess;
  /** The bound on the wait for `exit` after SIGKILL (`EXIT_AFTER_KILL_MS`). */
  killTimer?: ReturnType<typeof setTimeout>;
  /** The bound passed: `exited` rejected, and each later frame of the spawn is dropped. The call
   * stays open, so that its frames, and its `exit` when it comes, are no frame for no open call. */
  lost?: boolean;
};
type FileCall = {
  kind: "read" | "write" | "stat" | "lstat" | "readdir" | "unlink" | "env";
  path: string;
  /** A read's `max`, which its answer may not pass. */
  max?: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  /** The time limit of the call (`fileOpMs`). */
  timer?: ReturnType<typeof setTimeout>;
};
/** A safe op that answers one `ok` with no fields: mkdir, rename, remove, default-acl. */
type SafeCall = {
  kind: "mkdir" | "rename" | "remove" | "default-acl";
  path: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};
/** A stream read: its state on the client's side. */
type ReadCall = {
  kind: "stream-read";
  path: string;
  max: number;
  window: number;
  /** Bytes of credit given, and bytes received. */
  granted: number;
  received: number;
  opened: boolean;
  /** The client asked for a cancel: the answer is ECANCELED, and then the call is done. */
  cancelling: boolean;
  resolveOpened: (o: StreamOpened) => void;
  rejectOpened: (err: Error) => void;
  body: Readable;
  timer?: ReturnType<typeof setTimeout>;
  /** The time that the client waited on the serving side, in all, and when its wait now began
   * (`streamBudgetMs`). */
  waitedMs?: number;
  armedAt?: number;
};
/** A stream write: its state on the client's side. */
type WriteCall = {
  kind: "stream-write";
  path: string;
  window: number;
  opened: boolean;
  sent: number;
  acked: number;
  /** The count of bytes in all at the end of each chunk sent and not yet said written: the serving
   * side takes at most 64 chunks that wait (the contract), so a writer of small chunks waits on
   * their number as well as on the window. */
  ends: number[];
  closing: boolean;
  /** The writer's side: its body, and its `done`. */
  body: Writable;
  resolveDone: (n: number) => void;
  rejectDone: (err: Error) => void;
  /** Who waits: the open, a window that has room, the close. */
  onOpened?: (err?: Error) => void;
  onRoom?: (err?: Error) => void;
  onClosed?: (err: Error | undefined, bytes?: number) => void;
  failed?: Error;
  timer?: ReturnType<typeof setTimeout>;
  waitedMs?: number;
  armedAt?: number;
};
type Call = SpawnCall | FileCall | SafeCall | ReadCall | WriteCall;
type TimedCall = FileCall | SafeCall | ReadCall | WriteCall;

/** One channel and the calls open on it. */
type Live = {
  channel: SpawnerChannel;
  calls: Map<string, Call>;
  chunks: Buffer[];
  length: number;
  dead: boolean;
};

class SpawnedProcess implements Spawned {
  readonly started: Promise<number>;
  readonly exited: Promise<SpawnExit>;
  pid: number | undefined;
  #resolveStarted!: (pid: number) => void;
  #rejectStarted!: (err: Error) => void;
  #resolveExited!: (exit: SpawnExit) => void;
  #rejectExited!: (err: Error) => void;
  readonly #owner: Spawner;
  readonly #live: Live | undefined;
  readonly #id: string;

  constructor(owner: Spawner, live: Live | undefined, id: string) {
    this.#owner = owner;
    this.#live = live;
    this.#id = id;
    this.started = new Promise((resolve, reject) => {
      this.#resolveStarted = resolve;
      this.#rejectStarted = reject;
    });
    this.exited = new Promise((resolve, reject) => {
      this.#resolveExited = resolve;
      this.#rejectExited = reject;
    });
    // A caller that reads only `exited` leaves no rejection of `started` unhandled.
    this.started.catch(() => {});
    this.exited.catch(() => {});
  }

  markStarted(pid: number): void {
    this.pid = pid;
    this.#resolveStarted(pid);
  }

  markExited(exit: SpawnExit): void {
    this.#resolveExited(exit);
  }

  fail(err: Error): void {
    this.#rejectStarted(err);
    this.#rejectExited(err);
  }

  write(data: Buffer | string): void {
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    if (bytes.length === 0) return;
    this.#owner.sendOn(this.#live, { op: "stdin", id: this.#id, data: bytes.toString("base64") });
  }

  end(): void {
    this.#owner.sendOn(this.#live, { op: "stdin-end", id: this.#id });
  }

  pause(): void {
    this.#owner.sendOn(this.#live, { op: "pause", id: this.#id });
  }

  resume(): void {
    this.#owner.sendOn(this.#live, { op: "resume", id: this.#id });
  }

  signal(signal: NodeJS.Signals): void {
    // On the spawner that started it, by its id: the spawner knows the group for some minutes
    // after its exit. When that connection is gone, nothing is sent: the pid is the Sandbox's word,
    // and in the Harness's pod it could name the Harness's own group (ADR-0084).
    this.#owner.sendOn(this.#live, { op: "signal", id: this.#id, signal });
    if (signal === "SIGKILL") this.#owner.killSent(this.#live, this.#id);
  }
}

/**
 * The spawner, started once and started again when it ends. Calls are many at once: each has its
 * own id on the one channel.
 */
export class Spawner implements FileOps {
  readonly #opts: SpawnerOptions;
  readonly #transport: SpawnerTransport;
  readonly #log: (line: string) => void;
  #live: Live | undefined;
  #closed = false;
  #draining = false;
  #seq = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(opts: SpawnerOptions) {
    this.#opts = opts;
    this.#log = opts.log ?? ((line) => console.error(line));
    this.#transport = opts.transport;
    this.#ensure();
  }

  get #maxFrame(): number {
    return this.#transport.maxFrame ?? MAX_FRAME;
  }

  /** Start `req` in the domain. */
  spawn(req: SpawnRequest, handlers: SpawnHandlers = {}): Spawned {
    const live = this.#ensure();
    const id = this.#nextId();
    const proc = new SpawnedProcess(this, live, id);
    const file = req.argv[0] ?? "";
    if (live === undefined) {
      proc.fail(new SpawnerGoneError("the guest agent's channel is closed: this Harness starts no process"));
      return proc;
    }
    const adj = req.oomScoreAdj;
    if (adj !== undefined && !(Number.isInteger(adj) && adj >= -1000 && adj <= 1000)) {
      proc.fail(new SpawnError(file, "EINVAL", `oomScoreAdj ${adj} is not from -1000 to 1000`));
      return proc;
    }
    live.calls.set(id, { kind: "spawn", file, state: "starting", handlers, proc });
    this.#hold(live);
    this.sendOn(live, {
      op: "spawn",
      id,
      argv: [...req.argv],
      env: { ...req.env },
      cwd: req.cwd,
      stdin: req.stdin === true,
      ...(req.oomScoreAdj !== undefined ? { oomScoreAdj: req.oomScoreAdj } : {}),
      ...(req.tied === true ? { tied: true } : {}),
      ...(req.guestHarness === true ? { guestHarness: true } : {}),
    });
    return proc;
  }

  read(path: string, opts: { max?: number } = {}): Promise<Buffer> {
    const max = opts.max ?? this.#transport.maxRead;
    if (max !== undefined && !(Number.isSafeInteger(max) && max >= 0)) {
      return Promise.reject(new FileOpError("EINVAL", `read ${path}: max ${max} is no count of bytes`, path));
    }
    return this.#fileOp("read", path, undefined, max) as Promise<Buffer>;
  }

  write(path: string, data: Buffer | string): Promise<void> {
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    return this.#fileOp("write", path, bytes.toString("base64")) as Promise<void>;
  }

  stat(path: string): Promise<StatAnswer> {
    return this.#fileOp("stat", path) as Promise<StatAnswer>;
  }

  /** Like `stat`, but a link is answered as the link, not what it names. */
  lstat(path: string): Promise<LstatAnswer> {
    return this.#fileOp("lstat", path) as Promise<LstatAnswer>;
  }

  /** The names in a folder, sorted. With `max`, a folder with more names fails with `TOO_LARGE`. */
  readdir(path: string, opts: { max?: number } = {}): Promise<string[]> {
    if (opts.max !== undefined && !isCount(opts.max)) {
      return Promise.reject(new FileOpError("EINVAL", `readdir ${path}: max ${opts.max} is no count`, path));
    }
    return this.#fileOp("readdir", path, undefined, opts.max) as Promise<string[]>;
  }

  unlink(path: string): Promise<void> {
    return this.#fileOp("unlink", path) as Promise<void>;
  }

  /**
   * The env that the serving process started with, as data (ADR-0084): on the guest agent's
   * connection, the Sandbox container's start env, without the guest agent's own `JR2_GUEST_*`.
   * Each name and value is checked and bounded (`isStartEnv`): a wrong answer ends the channel.
   */
  env(): Promise<Record<string, string>> {
    return this.#fileOp("env", "") as Promise<Record<string, string>>;
  }

  /** Make the folder `path` beneath `root`, and each missing folder above it, by the safe open
   * (ADR-0076): a part that is there must be a folder, not a link. */
  mkdir(root: string, path: string): Promise<void> {
    return this.#safeOp("mkdir", { root, path }, `${root}/${path}`) as Promise<void>;
  }

  /** Set the default ACL `u::rwx,g::rwx,o::r-x` on the folder `path` beneath `root`, by the safe open
   * (ADR-0005, ADR-0076): each file made beneath it later is group-writable whatever the umask.
   * The serving process sets it itself, with no program of the image. A file system with no POSIX
   * ACL fails with ENOTSUP. */
  defaultAcl(root: string, path: string): Promise<void> {
    return this.#safeOp("default-acl", { root, path }, `${root}/${path}`) as Promise<void>;
  }

  /** Move `from` to `to`, both beneath `root`, by the safe open (ADR-0076). A link moves as the
   * link. With `noReplace`, a name at `to` fails with EEXIST. */
  rename(root: string, from: string, to: string, opts: { noReplace?: boolean } = {}): Promise<void> {
    return this.#safeOp(
      "rename",
      { root, from, to, ...(opts.noReplace ? { noReplace: true } : {}) },
      `${root}/${from}`,
    ) as Promise<void>;
  }

  /** Remove `path` beneath `root`: a file, a link (never what it names), or a folder with all that
   * it holds, by the safe open (ADR-0076). A large folder goes in calls of at most `REMOVE_BATCH`
   * names, each with its own time (`fileOpMs`), so a remove of a large tree on a slow disk is no
   * guest agent that does not answer, and no call ends the connection for it. `signal` stops it
   * between two calls. */
  async remove(root: string, path: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
    for (let round = 0; ; round++) {
      if (opts.signal?.aborted) {
        throw new FileOpError("ECANCELED", `remove ${root}/${path}: the remove was stopped`, `${root}/${path}`);
      }
      if (round >= MAX_REMOVE_CALLS) {
        throw new FileOpError(
          "ENOTEMPTY",
          `remove ${root}/${path}: names were still there after ${MAX_REMOVE_CALLS} calls of ${REMOVE_BATCH} names`,
          `${root}/${path}`,
        );
      }
      const more = (await this.#safeOp("remove", { root, path, max: REMOVE_BATCH }, `${root}/${path}`)) as boolean;
      if (!more) return;
    }
  }

  /**
   * Read the regular file `path` beneath `root` as a stream, by the safe open (ADR-0076): no link
   * at any part, no `..`, no other mount, no FIFO, no device, no folder. At most `max` bytes: a
   * larger file fails with `TOO_LARGE`. The flow is a credit window of `window` bytes (default
   * `STREAM_WINDOW`): the client gives credit as `body` is read, so a reader that does not read
   * holds at most two windows (what waits in `body`, and the credit out). A part beyond the credit or beyond `max` breaks the contract.
   */
  readStream(root: string, path: string, opts: { max: number; window?: number }): ReadStream {
    const live = this.#ensure();
    const id = this.#nextId();
    const window = opts.window ?? STREAM_WINDOW;
    const where = `${root}/${path}`;
    let resolveOpened!: (o: StreamOpened) => void;
    let rejectOpened!: (err: Error) => void;
    const opened = new Promise<StreamOpened>((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    opened.catch(() => {});
    const call: ReadCall = {
      kind: "stream-read",
      path: where,
      max: opts.max,
      window,
      granted: 0,
      received: 0,
      opened: false,
      cancelling: false,
      resolveOpened,
      rejectOpened,
      body: undefined as unknown as Readable,
    };
    call.body = new Readable({
      highWaterMark: Math.max(1, Math.min(window, STREAM_WINDOW)),
      read: () => this.#credit(live, id, call),
      destroy: (err, cb) => {
        this.#cancelStream(live, id, call);
        cb(err);
      },
    });
    call.body.on("error", () => {});
    const fail = (err: Error): ReadStream => {
      rejectOpened(err);
      call.body.destroy(err);
      return { opened, body: call.body };
    };
    if (!isCount(opts.max) || !isCount(window) || window > MAX_CREDIT) {
      return fail(
        new FileOpError("EINVAL", `stream-read ${where}: max ${opts.max} or window ${window} is no count`, where),
      );
    }
    if (live === undefined) return fail(new SpawnerGoneError("the guest agent's channel is closed"));
    live.calls.set(id, call);
    call.granted = window;
    this.#hold(live);
    this.#arm(live, id, call);
    this.sendOn(live, { op: "stream-read", id, root, path, max: opts.max, window });
    return { opened, body: call.body };
  }

  /** The whole regular file `path` beneath `root`, by `readStream`, with what it said first. */
  async readFile(
    root: string,
    path: string,
    opts: { max: number; signal?: AbortSignal },
  ): Promise<StreamOpened & { data: Buffer }> {
    const { opened, body } = this.readStream(root, path, {
      max: opts.max,
      window: Math.min(STREAM_WINDOW, opts.max + 1),
    });
    const onAbort = () => body.destroy(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (opts.signal?.aborted) onAbort();
      const info = await opened;
      const parts: Buffer[] = [];
      for await (const part of body) parts.push(part as Buffer);
      return { ...info, data: Buffer.concat(parts) };
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Make the NEW file `path` beneath `root` and write it as a stream, by the safe open (ADR-0076):
   * a name that is there (a link among them) fails with EEXIST. `body` sends at most `window`
   * bytes (default `STREAM_WINDOW`) ahead of the counts that the serving side says it wrote; its
   * end closes the file. `done` settles with the count of bytes written. A body destroyed before
   * its end cancels the write, and the serving side removes the file.
   */
  writeStream(
    root: string,
    path: string,
    opts: { mode?: number; window?: number } = {},
  ): { body: Writable; done: Promise<number> } {
    const live = this.#ensure();
    const id = this.#nextId();
    const where = `${root}/${path}`;
    const window = opts.window ?? STREAM_WINDOW;
    let resolveDone!: (n: number) => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<number>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    done.catch(() => {});
    const call: WriteCall = {
      kind: "stream-write",
      path: where,
      window,
      opened: false,
      sent: 0,
      acked: 0,
      ends: [],
      closing: false,
      body: undefined as unknown as Writable,
      resolveDone,
      rejectDone,
    };
    const body = new Writable({
      highWaterMark: WRITE_CHUNK,
      construct: (cb) => {
        if (call.failed) return cb(call.failed);
        if (call.opened) return cb();
        call.onOpened = (err) => {
          call.onOpened = undefined;
          cb(err);
        };
      },
      write: (chunk: Buffer, _enc, cb) =>
        void this.#writeChunks(live, id, call, chunk).then(
          () => cb(),
          (err: Error) => cb(err),
        ),
      final: (cb) => {
        if (call.failed) return cb(call.failed);
        call.closing = true;
        call.onClosed = (err, bytes) => {
          call.onClosed = undefined;
          if (err) {
            rejectDone(err);
            return cb(err);
          }
          resolveDone(bytes!);
          cb();
        };
        if (live !== undefined) this.#arm(live, id, call);
        this.sendOn(live, { op: "close", id });
      },
      destroy: (err, cb) => {
        if (err) rejectDone(err);
        this.#cancelStream(live, id, call);
        if (!call.failed)
          rejectDone(new FileOpError("ECANCELED", `stream-write ${where}: the write was cancelled`, where));
        cb(err);
      },
    });
    call.body = body;
    body.on("error", () => {});
    const mode = opts.mode;
    if (
      !isCount(window) ||
      window < 1 ||
      (mode !== undefined && !(Number.isInteger(mode) && mode >= 0 && mode <= 0o777))
    ) {
      const err = new FileOpError("EINVAL", `stream-write ${where}: mode ${mode} or window ${window} is wrong`, where);
      call.failed = err;
      rejectDone(err);
      body.destroy(err);
      return { body, done };
    }
    if (live === undefined) {
      const err = new SpawnerGoneError("the guest agent's channel is closed");
      call.failed = err;
      rejectDone(err);
      body.destroy(err);
      return { body, done };
    }
    live.calls.set(id, call);
    this.#hold(live);
    this.#arm(live, id, call);
    this.sendOn(live, { op: "stream-write", id, root, path, ...(mode !== undefined ? { mode } : {}) });
    return { body, done };
  }

  /** Make the NEW file `path` beneath `root` with `data`, by `writeStream`: the count of bytes. */
  async writeFile(root: string, path: string, data: Buffer | string, opts: { mode?: number } = {}): Promise<number> {
    const { body, done } = this.writeStream(root, path, opts);
    body.end(typeof data === "string" ? Buffer.from(data) : data);
    return done;
  }

  /**
   * The Harness drains (ADR-0031): the live channel serves its calls to its end, and no channel
   * comes after it. A Custodian that stops is not replaced (ADR-0021), and its Sandbox goes with it,
   * so a guest agent that is gone does not come back: a call that waited for its next connection
   * would hold the Harness until the pod's termination grace ends it.
   */
  drain(): void {
    if (this.#closed || this.#draining) return;
    // A channel that ended a moment ago has its next one now, so that the transport can end it.
    this.#ensure();
    this.#draining = true;
    this.#transport.drain?.();
  }

  /** End the channel: the spawner exits, and none starts again. Its processes run on. */
  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    const live = this.#live;
    if (live !== undefined) {
      this.#gone(live, "the guest agent's channel was closed");
      live.channel.end();
    }
    this.#transport.close?.();
  }

  /** Send one frame on `live`, when it is the spawner that runs now. False when it is not. */
  sendOn(live: Live | undefined, frame: Record<string, unknown>): boolean {
    if (live === undefined || live.dead || live !== this.#live) return false;
    return live.channel.write(`${JSON.stringify(frame)}\n`);
  }

  #nextId(): string {
    this.#seq += 1;
    return `c${this.#seq}`;
  }

  #fileOp(kind: FileCall["kind"], path: string, data?: string, max?: number): Promise<unknown> {
    const live = this.#ensure();
    if (live === undefined) return Promise.reject(new SpawnerGoneError("the guest agent's channel is closed"));
    const id = this.#nextId();
    return new Promise((resolve, reject) => {
      const call: FileCall = { kind, path, resolve, reject, ...(max !== undefined ? { max } : {}) };
      live.calls.set(id, call);
      const ms = this.#transport.fileOpMs;
      if (ms !== undefined) {
        call.timer = setTimeout(() => this.#late(live, id, call, ms), ms);
        call.timer.unref?.();
      }
      this.#hold(live);
      this.sendOn(live, {
        op: kind,
        id,
        ...(kind === "env" ? {} : { path }),
        ...(data !== undefined ? { data } : {}),
        ...(max !== undefined ? { max } : {}),
      });
    });
  }

  #safeOp(kind: SafeCall["kind"], fields: Record<string, unknown>, where: string): Promise<unknown> {
    const live = this.#ensure();
    if (live === undefined) return Promise.reject(new SpawnerGoneError("the guest agent's channel is closed"));
    const id = this.#nextId();
    return new Promise((resolve, reject) => {
      const call: SafeCall = { kind, path: where, resolve, reject };
      live.calls.set(id, call);
      this.#arm(live, id, call);
      this.#hold(live);
      this.sendOn(live, { op: kind, id, ...fields });
    });
  }

  /** Start (again) the time limit of a call that waits for an answer (`fileOpMs`). A stream's
   * limit is also inside its budget for the whole stream (`streamBudgetMs`): a frame re-arms the
   * limit, and never past the budget. */
  #arm(live: Live, id: string, call: TimedCall): void {
    if (call.timer !== undefined) clearTimeout(call.timer);
    call.timer = undefined;
    const ms = this.#transport.fileOpMs;
    if (ms === undefined) return;
    let wait = ms;
    if (call.kind === "stream-read" || call.kind === "stream-write") {
      const now = Date.now();
      call.waitedMs = (call.waitedMs ?? 0) + (call.armedAt !== undefined ? now - call.armedAt : 0);
      call.armedAt = now;
      const moved = call.kind === "stream-read" ? call.received : call.acked;
      wait = Math.max(0, Math.min(ms, streamBudgetMs(ms, moved) - call.waitedMs));
    }
    call.timer = setTimeout(() => this.#late(live, id, call, ms), wait);
    call.timer.unref?.();
  }

  /**
   * SIGKILL went to the spawn `id` (`SpawnedProcess.signal` alone calls this): its `exit` must come in
   * `EXIT_AFTER_KILL_MS`, else the spawn is lost. Each wait on a killed process (a Turn's `claude`, a
   * tool call, a step's git, a `command` Effect) ends in a bounded time.
   */
  killSent(live: Live | undefined, id: string): void {
    if (live === undefined || live.dead) return;
    const call = live.calls.get(id);
    if (call?.kind !== "spawn" || call.killTimer !== undefined || call.lost) return;
    call.killTimer = setTimeout(() => this.#lose(live, id, call), EXIT_AFTER_KILL_MS);
    call.killTimer.unref?.();
  }

  /** The bound after SIGKILL passed with no `exit`: the spawn's stream is lost. */
  #lose(live: Live, id: string, call: SpawnCall): void {
    call.killTimer = undefined;
    if (live.dead || live.calls.get(id) !== call) return;
    call.lost = true;
    call.handlers = {};
    const why = `the guest agent sent no exit of ${call.file.slice(0, 200)} in ${EXIT_AFTER_KILL_MS / 1000} s after SIGKILL, and the Harness reads its output no more: a process outside its group can hold that output, or the guest agent does not answer`;
    this.#log(
      logLine("harness", [
        ["action", "spawn-lost"],
        ["msg", why],
      ]),
    );
    this.#hold(live);
    call.proc.fail(new SpawnLostError(why));
  }

  /** Stop the time limit of a call that waits for nothing now: a stream whose reader reads nothing. */
  #disarm(call: TimedCall): void {
    if (call.timer !== undefined) clearTimeout(call.timer);
    call.timer = undefined;
    if ((call.kind === "stream-read" || call.kind === "stream-write") && call.armedAt !== undefined) {
      call.waitedMs = (call.waitedMs ?? 0) + (Date.now() - call.armedAt);
      call.armedAt = undefined;
    }
  }

  /** Give a stream read more credit, up to its window, when less than half of it is left. */
  #credit(live: Live | undefined, id: string, call: ReadCall): void {
    if (live === undefined || live.dead || live.calls.get(id) !== call || call.cancelling) return;
    // The body asks for more only while it holds less than one window (its high-water mark), so the
    // client holds at most two windows: the bytes that wait for the reader, and the credit out.
    // Credit goes when half of the window is used, and never past it. A body that asks and gets no
    // credit now asks again at its next part, which the credit out brings.
    const left = call.granted - call.received;
    if (left * 2 > call.window) return;
    const give = call.window - left;
    call.granted += give;
    this.#arm(live, id, call);
    this.sendOn(live, { op: "credit", id, bytes: give });
  }

  /** Ask the serving side to end a stream that is open. The call stays open until its answer. */
  #cancelStream(live: Live | undefined, id: string, call: ReadCall | WriteCall): void {
    if (live === undefined || live.dead || live.calls.get(id) !== call) return;
    if (call.kind === "stream-read") {
      if (call.cancelling) return;
      call.cancelling = true;
    } else {
      if (call.failed !== undefined) return;
      call.failed = new FileOpError("ECANCELED", `stream-write ${call.path}: the write was cancelled`, call.path);
    }
    this.#arm(live, id, call);
    this.sendOn(live, { op: "cancel", id });
  }

  /** Send `chunk` in parts, each only when the window has room for it. */
  async #writeChunks(live: Live | undefined, id: string, call: WriteCall, chunk: Buffer): Promise<void> {
    for (let at = 0; at < chunk.length; at += WRITE_CHUNK) {
      const part = chunk.subarray(at, at + WRITE_CHUNK);
      while (
        call.failed === undefined &&
        call.sent > call.acked &&
        (call.sent - call.acked + part.length > call.window || call.ends.length >= WRITE_CHUNKS_AHEAD)
      ) {
        await new Promise<void>((resolve) => {
          call.onRoom = () => {
            call.onRoom = undefined;
            resolve();
          };
        });
      }
      if (call.failed !== undefined) throw call.failed;
      if (live === undefined) throw new SpawnerGoneError("the guest agent's channel is closed");
      call.sent += part.length;
      call.ends.push(call.sent);
      this.#arm(live, id, call);
      this.sendOn(live, { op: "chunk", id, data: part.toString("base64") });
    }
  }

  /** Fail one call that is not a spawn with `err`, each in its own way. */
  #failCall(call: TimedCall, err: Error): void {
    this.#disarm(call);
    if (call.kind === "stream-read") {
      if (!call.opened) call.rejectOpened(err);
      if (!call.body.destroyed) call.body.destroy(err);
      return;
    }
    if (call.kind === "stream-write") {
      call.failed ??= err;
      call.rejectDone(err);
      call.onOpened?.(err);
      call.onRoom?.(err);
      call.onClosed?.(err);
      if (!call.body.destroyed) call.body.destroy(err);
      return;
    }
    call.reject(err);
  }

  /** A file op that had no answer in its time: it fails with words that say so, and the channel
   * ends, because the two sides no longer agree on which calls are open. */
  #late(live: Live, id: string, call: TimedCall, ms: number): void {
    if (live.dead || live.calls.get(id) !== call) return;
    const what = call.kind === "env" ? "the env" : `the ${call.kind} of ${call.path}`;
    const why = `the guest agent did not answer ${what} in ${ms / 1000} s`;
    this.#settle(live, id);
    this.#failCall(call, new SpawnerGoneError(`${why}; the connection is ended (ADR-0084)`));
    this.#log(
      logLine("harness", [
        ["action", "channel-ended"],
        ["reason", "answer-timeout"],
        ["msg", `${why}: the connection is ended, and its open calls fail (ADR-0084)`],
      ]),
    );
    this.#gone(live, why);
    live.channel.kill();
  }

  /** The spawner that runs now, started when none runs. Undefined once closed. */
  #ensure(): Live | undefined {
    if (this.#closed) return undefined;
    if (this.#live !== undefined && !this.#live.dead) return this.#live;
    // A spawner that broke the contract is killed, and its exit may not have come yet: a new one
    // starts now, and the old one's exit then starts nothing (`#ended`).
    this.#live = undefined;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const live = {
      calls: new Map(),
      chunks: [],
      length: 0,
      dead: false,
    } as unknown as Live;
    this.#live = live;
    live.channel = this.#transport.open({
      data: (chunk) => this.#onData(live, chunk),
      ended: (why) => this.#ended(live, why),
    });
    this.#hold(live);
    return live;
  }

  /** The event loop waits for the channel only while a call is open on it. */
  #hold(live: Live): void {
    // A lost spawn holds nothing: no one waits for it now.
    let open = false;
    for (const call of live.calls.values()) {
      if (call.kind !== "spawn" || !call.lost) {
        open = true;
        break;
      }
    }
    live.channel.hold(open && !live.dead);
  }

  #ended(live: Live, why: string): void {
    this.#gone(live, why);
    if (this.#live !== live) return;
    this.#live = undefined;
    if (this.#closed) return;
    // The next channel opens at once: on the guest agent's transport it waits for the next
    // connection. After `drain` there is none, and each later call fails.
    this.#closed = this.#draining;
    const next = this.#draining ? "the Harness drains, so it waits for no other" : this.#transport.restartWords();
    this.#log(
      logLine("harness", [
        ["action", "channel-ended"],
        ["reason", "ended"],
        ["msg", `${why}; ${next}`],
      ]),
    );
    if (this.#closed) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#ensure();
    }, 0);
    this.#timer.unref?.();
  }

  /** Fail every call open on `live`: it gives no more answers. */
  #gone(live: Live, why: string): void {
    if (live.dead) return;
    live.dead = true;
    live.chunks = [];
    live.length = 0;
    const calls = [...live.calls.values()];
    live.calls.clear();
    this.#hold(live);
    for (const call of calls) {
      if (call.kind === "spawn") {
        if (call.killTimer !== undefined) clearTimeout(call.killTimer);
        const ran = call.state === "running" ? "; the process may still run" : "";
        call.proc.fail(new SpawnerGoneError(`${why} before the answer came${ran}`));
      } else {
        this.#failCall(call, new SpawnerGoneError(`${why} before the ${call.kind} of ${call.path} was answered`));
      }
    }
  }

  /** A frame that breaks the contract: this spawner ends, and a new one starts. */
  #broken(live: Live, why: string): void {
    if (live.dead) return;
    this.#log(
      logLine("harness", [
        ["action", "channel-broken"],
        ["reason", "frame"],
        ["msg", `the guest agent sent ${why}: the channel is stopped, and its open calls fail (ADR-0084)`],
      ]),
    );
    this.#gone(live, `the guest agent sent ${why}`);
    live.channel.kill();
  }

  #onData(live: Live, chunk: Buffer): void {
    let rest = chunk;
    while (!live.dead) {
      const nl = rest.indexOf(0x0a);
      if (nl < 0) {
        live.chunks.push(rest);
        live.length += rest.length;
        if (live.length > this.#maxFrame) this.#broken(live, "a frame longer than the Harness reads");
        return;
      }
      const head = rest.subarray(0, nl);
      rest = rest.subarray(nl + 1);
      const line = live.chunks.length === 0 ? head : Buffer.concat([...live.chunks, head]);
      live.chunks = [];
      live.length = 0;
      if (line.length > this.#maxFrame) return this.#broken(live, "a frame longer than the Harness reads");
      // A throw in the handling of one frame stops this channel alone, as a bad frame does
      // (ADR-0084), and the Harness's other work goes on. The cause can be the guest agent's frame
      // or the Harness's own code that takes the answer, so the words blame neither, and the log
      // keeps the stack.
      try {
        this.#onFrame(live, line);
      } catch (err) {
        if (live.dead) return;
        const why = "the Harness could not handle a frame of the guest agent";
        // The line, with the error's name and message, then the frames of its stack on the lines
        // after it, as node writes them. The stack's first line is left out: it is the message
        // again, which can hold a newline, and only the line's value escapes it.
        const line = logLine("harness", [
          ["action", "frame-threw"],
          ["error", String(err)],
          ["msg", why],
        ]);
        this.#log(line + stackFrames(err));
        this.#gone(live, why);
        live.channel.kill();
        return;
      }
    }
  }

  #onFrame(live: Live, line: Buffer): void {
    let frame: unknown;
    try {
      frame = JSON.parse(line.toString("utf8"));
    } catch {
      return this.#broken(live, "a frame that is not JSON");
    }
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
      return this.#broken(live, "a frame that is not an object");
    }
    const f = frame as Record<string, unknown>;
    if (f.id === undefined && (f.op === "memory-kill" || f.op === "memory-peak") && this.#opts.onEvent !== undefined) {
      let wrong: string | undefined;
      try {
        wrong = this.#opts.onEvent(f);
      } catch (err) {
        this.#log(
          logLine("harness", [
            ["action", "listener-threw"],
            ["error", err instanceof Error ? err.message : String(err)],
            ["msg", "an event's taker threw"],
          ]),
        );
      }
      if (wrong !== undefined) return this.#broken(live, wrong);
      return;
    }
    if (typeof f.id !== "string") return this.#broken(live, "a frame with no id");
    const call = live.calls.get(f.id);
    if (call === undefined) return this.#broken(live, "a frame for no open call");
    if (call.kind === "stream-read") return this.#onReadFrame(live, f.id, call, f);
    if (call.kind === "stream-write") return this.#onWriteFrame(live, f.id, call, f);
    const op = f.op;
    if (op === "error") {
      if (typeof f.code !== "string" || !ERRNO.test(f.code) || typeof f.message !== "string") {
        return this.#broken(live, "an error frame with wrong fields");
      }
      if (call.kind === "spawn") {
        if (call.state !== "starting") return this.#broken(live, "an error frame for a started process");
        this.#settle(live, f.id);
        call.proc.fail(new SpawnError(call.file, f.code, f.message.slice(0, 4096)));
        return;
      }
      if (f.code === TOO_LARGE) {
        if ((call.kind !== "read" && call.kind !== "readdir") || call.max === undefined)
          return this.#broken(live, "ETOOLARGE for no read with a max");
        this.#settle(live, f.id);
        const words =
          call.kind === "read"
            ? tooLargeWords(call.path, call.max)
            : `readdir ${call.path}: the folder has more than ${call.max} names`;
        call.reject(new FileOpError(TOO_LARGE, words, call.path));
        return;
      }
      this.#settle(live, f.id);
      call.reject(new FileOpError(f.code, f.message.slice(0, 4096), call.path));
      return;
    }
    if (call.kind === "spawn") return this.#onSpawnFrame(live, f.id, call, f);
    if (op !== "ok") return this.#broken(live, `a ${String(op).slice(0, 20)} frame for a file op`);
    if (call.kind === "read") {
      if (typeof f.data !== "string" || !isBase64(f.data)) return this.#broken(live, "a read answer with no data");
      const bytes = Buffer.from(f.data, "base64");
      if (call.max !== undefined && bytes.length > call.max) {
        return this.#broken(live, "a read answer longer than its max");
      }
      this.#settle(live, f.id);
      call.resolve(bytes);
      return;
    }
    if (call.kind === "lstat") {
      const kind = f.kind;
      if (
        (kind !== "file" && kind !== "directory" && kind !== "link" && kind !== "other") ||
        !isCount(f.size) ||
        typeof f.mtimeMs !== "number" ||
        !Number.isFinite(f.mtimeMs) ||
        (kind === "link") !== (typeof f.target === "string") ||
        (typeof f.target === "string" &&
          (f.target.length === 0 || f.target.length > MAX_LINK_TARGET || f.target.includes("\0")))
      ) {
        return this.#broken(live, "an lstat answer with wrong fields");
      }
      this.#settle(live, f.id);
      call.resolve({
        kind,
        size: f.size,
        mtimeMs: f.mtimeMs,
        ...(kind === "link" ? { target: f.target as string } : {}),
      } satisfies LstatAnswer);
      return;
    }
    if (call.kind === "remove") {
      // `more`: the remove took its `max` of names, and names are left (the contract).
      if (f.more !== undefined && f.more !== true) return this.#broken(live, "a remove answer with a wrong more");
      this.#settle(live, f.id);
      call.resolve(f.more === true);
      return;
    }
    if (
      call.kind === "write" ||
      call.kind === "unlink" ||
      call.kind === "mkdir" ||
      call.kind === "rename" ||
      call.kind === "default-acl"
    ) {
      this.#settle(live, f.id);
      call.resolve(undefined);
      return;
    }
    if (call.kind === "env") {
      const env = f.env;
      if (!isStartEnv(env)) return this.#broken(live, "an env answer with wrong names or values, or too many");
      this.#settle(live, f.id);
      // Own data properties alone: a name such as `__proto__` stays a name.
      call.resolve(Object.fromEntries(Object.entries(env)));
      return;
    }
    if (call.kind === "readdir") {
      // Each name is one entry of one folder: never empty, `.` or `..`, and with no `/` or NUL, so
      // a join with the folder names a path in it and nowhere else.
      const names = f.names;
      if (!Array.isArray(names) || (call.max !== undefined && names.length > call.max) || !names.every(isEntryName)) {
        return this.#broken(live, "a readdir answer with wrong names");
      }
      this.#settle(live, f.id);
      call.resolve([...names]);
      return;
    }
    const kind = f.kind;
    if (
      (kind !== "file" && kind !== "directory" && kind !== "other") ||
      !isCount(f.size) ||
      typeof f.mtimeMs !== "number" ||
      !Number.isFinite(f.mtimeMs) ||
      typeof f.realpath !== "string" ||
      !f.realpath.startsWith("/") ||
      Buffer.byteLength(f.realpath) > PATH_MAX ||
      f.realpath.includes("\0")
    ) {
      return this.#broken(live, "a stat answer with wrong fields");
    }
    this.#settle(live, f.id);
    call.resolve({ kind, size: f.size, mtimeMs: f.mtimeMs, realpath: f.realpath } satisfies StatAnswer);
  }

  /** The error of an error frame, or the words of a frame that has wrong fields. */
  #errorOf(call: ReadCall | WriteCall, f: Record<string, unknown>): FileOpError | string {
    if (typeof f.code !== "string" || !ERRNO.test(f.code) || typeof f.message !== "string") {
      return "an error frame with wrong fields";
    }
    if (f.code === TOO_LARGE) {
      if (call.kind !== "stream-read") return "ETOOLARGE for no read with a max";
      return new FileOpError(TOO_LARGE, tooLargeWords(call.path, call.max), call.path);
    }
    return new FileOpError(f.code, f.message.slice(0, 4096), call.path);
  }

  /** A frame of a stream read: `opened`, then `data` within the credit and the max, then `end` with
   * the count of bytes sent; or `error` at any point. */
  #onReadFrame(live: Live, id: string, call: ReadCall, f: Record<string, unknown>): void {
    switch (f.op) {
      case "error": {
        const err = this.#errorOf(call, f);
        if (typeof err === "string") return this.#broken(live, err);
        this.#settle(live, id);
        if (call.cancelling && err.code === "ECANCELED") {
          if (!call.opened) call.rejectOpened(err);
          return;
        }
        this.#failCall(call, err);
        return;
      }
      case "opened": {
        if (call.opened || !isCount(f.size) || !isCount(f.links) || f.size > call.max) {
          return this.#broken(live, "an opened frame out of order or with wrong fields");
        }
        call.opened = true;
        call.resolveOpened({ size: f.size, links: f.links });
        if (call.granted === call.received) this.#disarm(call);
        return;
      }
      case "data": {
        if (!call.opened || typeof f.data !== "string" || !isBase64(f.data)) {
          return this.#broken(live, "a data frame out of order or with wrong fields");
        }
        const bytes = Buffer.from(f.data, "base64");
        if (bytes.length === 0 || bytes.length > STREAM_PART) return this.#broken(live, "a data frame of a wrong size");
        if (call.received + bytes.length > call.granted)
          return this.#broken(live, "more bytes than the credit it was given");
        if (call.received + bytes.length > call.max) return this.#broken(live, "more bytes than the read's max");
        call.received += bytes.length;
        // While a cancel is in progress, its own limit stands: a frame does not move it (H-9).
        if (call.cancelling) return;
        if (call.granted === call.received) this.#disarm(call);
        else this.#arm(live, id, call);
        if (!call.cancelling && !call.body.destroyed) call.body.push(bytes);
        return;
      }
      case "end": {
        if (!call.opened || f.bytes !== call.received)
          return this.#broken(live, "an end frame out of order or with a wrong count");
        this.#settle(live, id);
        if (!call.cancelling && !call.body.destroyed) call.body.push(null);
        return;
      }
      default:
        return this.#broken(live, `a ${String(f.op).slice(0, 20)} frame for a stream read`);
    }
  }

  /** A frame of a stream write: `opened`, then a `wrote` for each chunk with the count in all, then
   * `ok` with the count after the close; or `error` at any point. */
  #onWriteFrame(live: Live, id: string, call: WriteCall, f: Record<string, unknown>): void {
    switch (f.op) {
      case "error": {
        const err = this.#errorOf(call, f);
        if (typeof err === "string") return this.#broken(live, err);
        this.#settle(live, id);
        this.#failCall(call, err);
        return;
      }
      case "opened": {
        if (call.opened) return this.#broken(live, "a second opened frame for a stream write");
        call.opened = true;
        if (call.sent === call.acked && !call.closing) this.#disarm(call);
        call.onOpened?.();
        return;
      }
      case "wrote": {
        if (!call.opened || !isCount(f.bytes) || f.bytes <= call.acked || f.bytes > call.sent) {
          return this.#broken(live, "a wrote frame out of order or with a wrong count");
        }
        call.acked = f.bytes;
        while (call.ends.length > 0 && call.ends[0]! <= call.acked) call.ends.shift();
        // While a cancel is in progress (`failed`), its own limit stands.
        if (call.failed === undefined) {
          if (call.acked === call.sent && !call.closing) this.#disarm(call);
          else this.#arm(live, id, call);
        }
        call.onRoom?.();
        return;
      }
      case "ok": {
        if (!call.closing || f.bytes !== call.sent)
          return this.#broken(live, "an ok frame before the close or with a wrong count");
        this.#settle(live, id);
        call.onClosed?.(undefined, call.sent);
        return;
      }
      default:
        return this.#broken(live, `a ${String(f.op).slice(0, 20)} frame for a stream write`);
    }
  }

  #onSpawnFrame(live: Live, id: string, call: SpawnCall, f: Record<string, unknown>): void {
    // A lost spawn's frames are dropped, and its `exit` closes the call.
    if (call.lost) {
      if (f.op === "exit") this.#settle(live, id);
      return;
    }
    switch (f.op) {
      case "started": {
        if (call.state !== "starting" || !isCount(f.pid) || f.pid < 2) {
          return this.#broken(live, "a started frame out of order or with no pid");
        }
        call.state = "running";
        call.proc.markStarted(f.pid);
        return;
      }
      case "out": {
        if (call.state !== "running") return this.#broken(live, "output before its process started");
        if ((f.stream !== "stdout" && f.stream !== "stderr") || typeof f.data !== "string" || !isBase64(f.data)) {
          return this.#broken(live, "an output frame with wrong fields");
        }
        const handler = f.stream === "stdout" ? call.handlers.onStdout : call.handlers.onStderr;
        const bytes = Buffer.from(f.data, "base64");
        try {
          handler?.(bytes);
        } catch (err) {
          this.#log(
            logLine("harness", [
              ["action", "listener-threw"],
              ["error", err instanceof Error ? err.message : String(err)],
              ["msg", "an output handler threw"],
            ]),
          );
        }
        return;
      }
      case "exit": {
        if (call.state !== "running") return this.#broken(live, "an exit before its process started");
        const code = f.code;
        const signal = f.signal;
        if (!(code === null || (Number.isInteger(code) && (code as number) >= 0 && (code as number) <= 255))) {
          return this.#broken(live, "an exit frame with a wrong code");
        }
        if (!(signal === null || (typeof signal === "string" && SIGNAL.test(signal)))) {
          return this.#broken(live, "an exit frame with a wrong signal");
        }
        this.#settle(live, id);
        call.proc.markExited({ code: code as number | null, signal: signal as NodeJS.Signals | null });
        return;
      }
      default:
        return this.#broken(live, `a ${String(f.op).slice(0, 20)} frame for a process`);
    }
  }

  #settle(live: Live, id: string): void {
    const call = live.calls.get(id);
    if (call !== undefined && call.kind !== "spawn" && call.timer !== undefined) clearTimeout(call.timer);
    if (call?.kind === "spawn" && call.killTimer !== undefined) clearTimeout(call.killTimer);
    live.calls.delete(id);
    this.#hold(live);
  }
}

/** The bounds on a start env that a spawner answers (ADR-0084): the kernel's own for one string
 * of an env (`MAX_ARG_STRLEN`, 128 KiB), and a whole env that a program can start with. */
export const START_ENV_BOUNDS = { entries: 4096, name: 1024, value: 128 * 1024, total: 2 * 1024 * 1024 } as const;

/** An env as data: an object of strings, each name non-empty with no `=` and no NUL, each value
 * with no NUL, all within `START_ENV_BOUNDS`. */
function isStartEnv(v: unknown): v is Record<string, string> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const entries = Object.entries(v);
  if (entries.length > START_ENV_BOUNDS.entries) return false;
  let total = 0;
  for (const [name, value] of entries) {
    if (name === "" || name.length > START_ENV_BOUNDS.name || name.includes("=") || name.includes("\0")) return false;
    if (typeof value !== "string" || value.length > START_ENV_BOUNDS.value || value.includes("\0")) return false;
    total += name.length + value.length + 2;
    if (total > START_ENV_BOUNDS.total) return false;
  }
  return true;
}

/**
 * The time that a stream may wait on its serving side, in all: `fileOpMs`, and `fileOpMs` more for
 * each MiB that moved. The time counts only while the client waits for the serving side (a reader
 * that does not read stops it), so a slow reader in the Harness is no late guest agent. A guest agent
 * that sends one byte inside each `fileOpMs` once held a read of 64 MiB open for years (H-9); a real
 * one sends a MiB in milliseconds.
 */
export function streamBudgetMs(fileOpMs: number, movedBytes: number): number {
  return fileOpMs * (1 + Math.floor(movedBytes / (1024 * 1024)));
}

/** The most credit that one frame gives (the contract's 1 GiB). */
const MAX_CREDIT = 1024 * 1024 * 1024;

/** The longest link target that an `lstat` answers: Linux's PATH_MAX. */
const MAX_LINK_TARGET = 4096;

/** The Harness's words for a file too large for one read: they reach the model as a tool error. */
export function tooLargeWords(path: string, max: number): string {
  return (
    `read ${path}: the file is larger than ${sizeWords(max)}, the most that one read takes (ADR-0084). ` +
    "Read a part of it with bash: head -c, tail -c, or sed -n 'A,Bp'."
  );
}

function sizeWords(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  return `${bytes} bytes`;
}

/** The longest name of one folder entry, in bytes: Linux's NAME_MAX. A longer one is no name, and
 * the bytes of an answer are the Sandbox's (M-9). */
const NAME_MAX = 255;

/** The longest path that a `stat` answers as its realpath, in bytes: Linux's PATH_MAX. */
const PATH_MAX = 4096;

function isEntryName(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v !== "" &&
    v !== "." &&
    v !== ".." &&
    !v.includes("/") &&
    !v.includes("\0") &&
    Buffer.byteLength(v) <= NAME_MAX
  );
}

function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** The frames of an error's stack, each line after a newline, from the first `    at `: empty when
 * it has none. */
export function stackFrames(err: unknown): string {
  const stack = err instanceof Error ? err.stack : undefined;
  const at = stack?.indexOf("\n    at ") ?? -1;
  return at < 0 ? "" : stack!.slice(at);
}
