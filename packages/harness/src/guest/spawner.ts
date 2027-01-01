// The client of the guest protocol (ADR-0076, ADR-0084): how the Harness of a Custodian starts each process
// that a model drives, and does each file tool's I/O, in the Sandbox. The guest agent of the Sandbox
// (`jr2-guest`) serves the guest protocol on one TLS connection that it opened to the Harness
// (`guest-listener.ts`, ADR-0058). Every process that it starts is in the Sandbox, which the
// Harness is not in.
//
// proto/jr2/guest/v1/guest.proto defines the frames and the rules of their order (ADR-0088). Each frame that the
// guest agent sends is DATA OF THE SANDBOX. The client checks each one against the definition (`guest-frame.ts`) and
// against what it asked: a frame that the definition refuses, names no call that is open, or is not an answer to its
// request now, ends that channel. Each open call then fails with a clear error, and the client waits for the guest
// agent's next connection. A process that the guest agent started runs on. Nothing that a frame holds can stop the
// Harness or put the client out of step. A caller that gives up on a call (a stream that it destroys, a process whose
// exit did not come) gets nothing more of it, and the client still reads the frames of the call, in their order, until
// the last one.
//
// What the client sends is what the Sandbox may hold: argv, cwd, the domain's env (`children.ts`),
// and a file's bytes. It sends nothing else.
//
// The channel is a seam (`SpawnerTransport`): the guest agent's connection, or a test's fake. What the
// Sandbox can make the Harness hold is bounded, because the Harness's container is small: a frame by the
// bound of its kind, before the client holds it, and the bytes that wait for a guest agent that does not
// read by the queue of `guest-listener.ts`. Each `read` has a `max` (`maxRead`), so a file too large for
// one frame is a clear error and not a dead connection, and each file op has a time (`fileOpMs`): a
// guest agent that does not answer fails that call, and the connection ends, because the two sides
// no longer agree on what is open.
//
// The safe file ops (ADR-0076) name a root and a path beneath it, and the serving side opens the
// path with openat2 beneath the root: no link, no `..`, no other mount. A
// stream read is a CREDIT WINDOW: the client gives credit as its reader takes the bytes, and a part
// beyond the credit, or beyond the read's `max`, is a broken contract. A stream write sends only a
// window ahead of the counts of bytes that the serving side says it wrote.
//
// The guest agent also sends events, frames that answer no call: its memory kills (ADR-0061) and its
// guard's running peak (ADR-0087). A client with a taker (`onEvent`) gives each good one to it; with
// no `onEvent` an event breaks the channel.

import { logLine } from "@jr2/agent-protocol/log-line";
import { Readable, Writable } from "node:stream";
import { create } from "@bufbuild/protobuf";
import { atGuest, atHarness, check, decode, LENGTH_BYTES, Refusal, type Start } from "./guest-frame.ts";
import { FrameInput, type Input, type Wrong } from "./guest-input.ts";
import { JOINED_BLOCK, JoinedBytes } from "../lib/joined-bytes.ts";
import {
  AtEnd,
  FileKind,
  FromGuestSchema,
  IfThere,
  InheritSchema,
  OutputStream,
  Removed,
  StatKind,
  ToGuestSchema,
  type FromGuest,
  type MemoryKill,
  type MemoryPeak,
  type ToGuest,
} from "./guestpb/jr2/guest/v1/guest_pb.js";

/** How a spawned process ended: its own exit, never a code that it did not give. With neither a code nor a signal,
 * the guest agent could not read how it ended, and no caller takes that as success. */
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
/** Why that code is no answer to each other request. */
const NO_MAX = "ETOOLARGE for no read with a max";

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
  /** The names in a folder. A real guest agent sorts them, and the client does not check it. */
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
   * process before it dials again (`AT_END_KILL`). A step's git (step-io.ts) is tied, so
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
  /** Bytes to its stdin (a spawn with `stdin: true`). After `end`, or with no stdin, they go nowhere. At most 64 MiB may
   * wait for a process that does not read: more ends it, and `exited` rejects (guest.proto, Stdin). */
  write(data: Buffer | string): void;
  /** Close its stdin. */
  end(): void;
  /** A signal to its whole process group. Nothing when the group has ended. */
  signal(signal: NodeJS.Signals): void;
  /** Stop reading its output until `resume`: its pipes fill, and its writes block.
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
  /** Send one frame. False when the channel cannot take it. */
  write(frame: Buffer): boolean;
  /** Resolves when the channel has room for `bytes` more beside what waits to be written, and when the channel ended. */
  room(bytes: number): Promise<void>;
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
  /** The `max` of a `read` that names none. Default: `MAX_READ`. */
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
  /** Takes each event of the guest agent (ADR-0061, ADR-0087). Omitted, an event breaks the channel. */
  onEvent?: (event: GuestEvent) => void;
};

/** One event of the guest agent, checked. The definition keeps the connection for two wrong values, and only for
 * them: `topDropped` says that the names of a kill were wrong, so its `top` may not be read; a peak that is undefined
 * was wrong. */
export type GuestEvent =
  | { kind: "memory-kill"; kill: MemoryKill; topDropped: boolean }
  | { kind: "memory-peak"; peak: MemoryPeak | undefined };

/** The largest `max` of a Read, and the most bytes of a Write: a file of that size fits in one frame (guest.proto). */
export const MAX_READ = 63 * 1024 * 1024;
/** The largest `max` of a Readdir, and the `max` of a `readdir` that names none (guest.proto). */
export const MAX_READDIR = 100_001;
/** The most bytes of one Stdin (guest.proto). */
export const STDIN_PART = 1024 * 1024;
/** The mode of a new file whose writer names none, before the umask. */
const NEW_FILE_MODE = 0o666;

/** The kind of a frame to the guest agent, by the name of its field. */
type ToKind = NonNullable<ToGuest["frame"]["case"]>;
/** The fields of a frame of the kind `K`: each one, so that the compiler finds a field that is not set. */
type Body<K extends ToKind> = Omit<Extract<ToGuest["frame"], { case: K }>["value"], "$typeName" | "$unknown">;
/** What a frame from the guest agent says. */
type Answer = FromGuest["frame"];

type SpawnCall = {
  kind: "spawn";
  file: string;
  state: "starting" | "running";
  handlers: SpawnHandlers;
  proc: SpawnedProcess;
  /** The bound on the wait for `exit` after SIGKILL (`EXIT_AFTER_KILL_MS`). */
  killTimer?: ReturnType<typeof setTimeout>;
  /** The bound passed: `exited` rejected, and its caller gets no later frame. The call stays open, and
   * the order of its frames is still checked, until its last frame. */
  lost?: boolean;
};
/** The answer of each request that has one answer, by the name of its field. */
const ANSWERS = {
  read: "readResult",
  write: "done",
  stat: "statResult",
  lstat: "lstatResult",
  readdir: "readdirResult",
  unlink: "done",
  env: "envResult",
  mkdir: "done",
  rename: "done",
  remove: "removeResult",
  "default-acl": "done",
} as const satisfies Record<string, NonNullable<Answer["case"]>>;
/** Each call that has more than one answer: the kinds of its frames besides `error`, and its name in a refusal. */
const FRAMES = {
  spawn: { words: "process", kinds: ["started", "output", "exit"] },
  "stream-read": { words: "stream read", kinds: ["readOpened", "part", "readEnd"] },
  "stream-write": { words: "stream write", kinds: ["writeOpened", "wrote", "writeEnd"] },
} satisfies Record<string, { words: string; kinds: NonNullable<Answer["case"]>[] }>;
/** A file op that has one answer. */
type FileCall = {
  kind: keyof typeof ANSWERS;
  path: string;
  /** The `max` of a read or a readdir, which its answer may not pass. */
  max?: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  /** The time limit of the call (`fileOpMs`). */
  timer?: ReturnType<typeof setTimeout>;
};
/** How many pieces below a whole block (`JOINED_BLOCK`) the body of a stream read gets as they come. */
const SMALL_PIECES = 256;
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
  /** What came and `body` did not take. `body` holds one piece at a time, so the small parts of a guest agent wait here,
   * joined. */
  held: JoinedBytes;
  /** `body` asked for bytes, and got none since. */
  wanted: boolean;
  /** How many pieces below a whole block `body` got. */
  smallPieces: number;
  /** The last frame came: `body` ends after what is held. */
  ended: boolean;
  /** A turn of `#deliver` comes. */
  delivers: boolean;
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
  /** The count of bytes in all at the end of each chunk sent and not yet said written: each `wrote` is the
   * answer of the first one. The serving side takes at most 64 chunks that wait (the contract), so a writer
   * of small chunks waits on their number as well as on the window. */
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
type TimedCall = FileCall | ReadCall | WriteCall;
type Call = SpawnCall | TimedCall;

/** One channel and the calls open on it. */
type Live = {
  channel: SpawnerChannel;
  calls: Map<number, Call>;
  /** The number of its last call: each call has a larger number than the one before it. */
  last: number;
  input: FrameInput;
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
  /** Where its request went. Undefined: the client refused the request, so the guest agent knows no such call, and a
   * later frame of it would end the connection. */
  #live: Live | undefined;
  #id = 0;
  /** Its stdin takes bytes. The guest agent ends a process that gets bytes for a stdin that it does not have. */
  #stdin: boolean;

  constructor(owner: Spawner, stdin: boolean) {
    this.#owner = owner;
    this.#stdin = stdin;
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

  /** Its request went to the guest agent on `live`, as the call `id`. */
  sent(live: Live, id: number): void {
    this.#live = live;
    this.#id = id;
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
    if (!this.#stdin) return;
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    for (let at = 0; at < bytes.length; at += STDIN_PART) {
      if (!this.#owner.sendOn(this.#live, this.#id, "stdin", { data: bytes.subarray(at, at + STDIN_PART) })) return;
    }
  }

  end(): void {
    if (!this.#stdin) return;
    this.#stdin = false;
    this.#owner.sendOn(this.#live, this.#id, "stdinEnd", {});
  }

  pause(): void {
    this.#owner.sendOn(this.#live, this.#id, "pause", {});
  }

  resume(): void {
    this.#owner.sendOn(this.#live, this.#id, "resume", {});
  }

  signal(signal: NodeJS.Signals): void {
    // On the spawner that started it, by its id: the spawner knows the group for some minutes
    // after its exit. When that connection is gone, nothing is sent: the pid is the Sandbox's word,
    // and in the Harness's pod it could name the Harness's own group (ADR-0084).
    this.#owner.sendOn(this.#live, this.#id, "signal", { name: signal });
    if (signal === "SIGKILL") this.#owner.killSent(this.#live, this.#id);
  }
}

/**
 * The spawner, started once and started again when it ends. Calls are many at once: each has its
 * own number on the one channel.
 */
export class Spawner implements FileOps {
  readonly #opts: SpawnerOptions;
  readonly #transport: SpawnerTransport;
  readonly #log: (line: string) => void;
  #live: Live | undefined;
  #closed = false;
  #draining = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The last `whenRoom`: each one waits for the one before it. */
  #sends: Promise<void> = Promise.resolve();

  constructor(opts: SpawnerOptions) {
    this.#opts = opts;
    this.#log = opts.log ?? ((line) => console.error(line));
    this.#transport = opts.transport;
    this.#ensure();
  }

  /** Start `req` in the domain. */
  spawn(req: SpawnRequest, handlers: SpawnHandlers = {}): Spawned {
    const live = this.#ensure();
    const proc = new SpawnedProcess(this, req.stdin === true);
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
    const call: SpawnCall = { kind: "spawn", file, state: "starting", handlers, proc };
    const id = nextCall(live);
    const sent = this.#begin(live, id, call, "spawn", {
      argv: [...req.argv],
      env: { ...req.env },
      folder: { case: "cwd", value: req.cwd },
      stdin: req.stdin === true,
      atEnd: req.tied === true ? AtEnd.KILL : AtEnd.RUN_ON,
      oom:
        adj === undefined ? { case: "oomInherit", value: create(InheritSchema) } : { case: "oomScoreAdj", value: adj },
      guestHarness: req.guestHarness === true,
      secretEnv: {},
    });
    if (sent) proc.sent(live, id);
    return proc;
  }

  /**
   * Call `send`, which sends `bytes` or nothing, when the channel has room for them, in the order of the calls. So large
   * payloads that come at one moment wait here, and do not fill the queue whose bound ends the channel. A channel that
   * makes no room in `fileOpMs` ends, as for a file op with no answer. After the end of a channel `send` is called at
   * once. The caller bounds what it holds. Rejects only when `send` throws.
   */
  whenRoom(bytes: number, send: () => void): Promise<void> {
    const sent = this.#sends.then(async () => {
      const live = this.#ensure();
      if (live !== undefined) await this.#room(live, bytes);
      send();
    });
    this.#sends = sent.catch(() => {});
    return sent;
  }

  async #room(live: Live, bytes: number): Promise<void> {
    const ms = this.#transport.fileOpMs;
    const timer =
      ms === undefined
        ? undefined
        : setTimeout(() => this.#silent(live, `the guest agent did not read what waits for it in ${ms / 1000} s`), ms);
    timer?.unref?.();
    try {
      await live.channel.room(bytes);
    } finally {
      clearTimeout(timer);
    }
  }

  read(path: string, opts: { max?: number } = {}): Promise<Buffer> {
    const max = opts.max ?? this.#transport.maxRead ?? MAX_READ;
    if (!isCount(max)) {
      return Promise.reject(new FileOpError("EINVAL", `read ${path}: max ${max} is no count of bytes`, path));
    }
    const most = Math.min(max, MAX_READ);
    return this.#fileOp("read", path, "read", { path, max: BigInt(most) }, most) as Promise<Buffer>;
  }

  write(path: string, data: Buffer | string): Promise<void> {
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    return this.#fileOp("write", path, "write", { path, data: bytes }) as Promise<void>;
  }

  stat(path: string): Promise<StatAnswer> {
    return this.#fileOp("stat", path, "stat", { path }) as Promise<StatAnswer>;
  }

  /** Like `stat`, but a link is answered as the link, not what it names. */
  lstat(path: string): Promise<LstatAnswer> {
    return this.#fileOp("lstat", path, "lstat", { path }) as Promise<LstatAnswer>;
  }

  /** The names in a folder. A folder with more names than `max` (at most, and by default,
   * `MAX_READDIR`) fails with `TOO_LARGE`. */
  readdir(path: string, opts: { max?: number } = {}): Promise<string[]> {
    if (opts.max !== undefined && !isCount(opts.max)) {
      return Promise.reject(new FileOpError("EINVAL", `readdir ${path}: max ${opts.max} is no count`, path));
    }
    const max = Math.min(opts.max ?? MAX_READDIR, MAX_READDIR);
    return this.#fileOp("readdir", path, "readdir", { path, max }, max) as Promise<string[]>;
  }

  unlink(path: string): Promise<void> {
    return this.#fileOp("unlink", path, "unlink", { path }) as Promise<void>;
  }

  /**
   * The env that the serving process started with, as data (ADR-0084): on the guest agent's
   * connection, the Sandbox container's start env, without the guest agent's own `JR2_GUEST_*`.
   * Each name and value is checked and bounded: a wrong answer ends the channel.
   */
  env(): Promise<Record<string, string>> {
    return this.#fileOp("env", "", "env", {}) as Promise<Record<string, string>>;
  }

  /** Make the folder `path` beneath `root`, and each missing folder above it, by the safe open
   * (ADR-0076): a part that is there must be a folder, not a link. */
  mkdir(root: string, path: string): Promise<void> {
    return this.#fileOp("mkdir", `${root}/${path}`, "mkdir", { root, path }) as Promise<void>;
  }

  /** Set the default ACL `u::rwx,g::rwx,o::r-x` on the folder `path` beneath `root`, by the safe open
   * (ADR-0005, ADR-0076): each file made beneath it later is group-writable whatever the umask.
   * The serving process sets it itself, with no program of the image. A file system with no POSIX
   * ACL fails with ENOTSUP. */
  defaultAcl(root: string, path: string): Promise<void> {
    return this.#fileOp("default-acl", `${root}/${path}`, "defaultAcl", { root, path }) as Promise<void>;
  }

  /** Move `from` to `to`, both beneath `root`, by the safe open (ADR-0076). A link moves as the
   * link. With `noReplace`, a name at `to` fails with EEXIST. */
  rename(root: string, from: string, to: string, opts: { noReplace?: boolean } = {}): Promise<void> {
    const ifThere = opts.noReplace === true ? IfThere.FAIL : IfThere.REPLACE;
    return this.#fileOp("rename", `${root}/${from}`, "rename", { root, from, to, ifThere }) as Promise<void>;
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
      const removed = await this.#fileOp("remove", `${root}/${path}`, "remove", { root, path, max: REMOVE_BATCH });
      if (removed === Removed.ALL) return;
    }
  }

  /**
   * Read the regular file `path` beneath `root` as a stream, by the safe open (ADR-0076): no link
   * at any part, no `..`, no other mount, no FIFO, no device, no folder. At most `max` bytes: a
   * larger file fails with `TOO_LARGE`. The flow is a credit window of `window` bytes (default
   * `STREAM_WINDOW`): the client gives credit as `body` is read, so a reader that does not read
   * holds at most two windows (what waits for it, and the credit out), in whatever parts the bytes come (`JoinedBytes`). A
   * part beyond the credit or beyond `max` breaks the contract.
   */
  readStream(root: string, path: string, opts: { max: number; window?: number }): ReadStream {
    const live = this.#ensure();
    const id = nextCall(live);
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
      held: new JoinedBytes(),
      wanted: false,
      smallPieces: 0,
      ended: false,
      delivers: false,
    };
    call.body = new Readable({
      // It asks for the next piece when it holds none.
      highWaterMark: 1,
      read: () => {
        // The reader takes the piece that the body holds.
        const waits = call.held.size;
        call.wanted = true;
        this.#deliver(call);
        this.#credit(live, id, call, waits);
      },
      destroy: (err, cb) => {
        call.held.clear();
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
    if (!isCount(opts.max) || !isCount(window) || window < 1 || window > MAX_CREDIT) {
      return fail(
        new FileOpError("EINVAL", `stream-read ${where}: max ${opts.max} or window ${window} is no count`, where),
      );
    }
    if (live === undefined) return fail(new SpawnerGoneError("the guest agent's channel is closed"));
    call.granted = window;
    this.#begin(live, id, call, "streamRead", { root, path, max: BigInt(opts.max), window });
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
      const parts = new JoinedBytes();
      for await (const part of body) parts.push(part as Buffer);
      return { ...info, data: parts.takeAll() };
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
    const id = nextCall(live);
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
        this.sendOn(live, id, "close", {});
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
    const mode = opts.mode ?? NEW_FILE_MODE;
    if (!isCount(window) || window < 1 || !(Number.isInteger(mode) && mode >= 1 && mode <= 0o777)) {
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
    this.#begin(live, id, call, "streamWrite", { root, path, mode });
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

  /** Send one frame of the call `id` on `live`, when it is the spawner that runs now. False when it is not. With
   * `opens` the frame opens its call, and it is sent only when the guest protocol takes it: else it throws. */
  sendOn<K extends ToKind>(live: Live | undefined, id: number, kind: K, body: Body<K>, opens = false): boolean {
    if (live === undefined || live.dead || live !== this.#live) return false;
    const says = { case: kind, value: body } as unknown as ToGuest["frame"];
    const frame = atGuest.encode(create(ToGuestSchema, { call: id, frame: says }));
    const refusal = opens ? check(ToGuestSchema, frame.subarray(LENGTH_BYTES)) : undefined;
    if (refusal !== undefined) throw refusal;
    return live.channel.write(frame);
  }

  /** Open a call: its request is the first frame. A request that the guest protocol does not take fails its call
   * alone, in words for the caller: the guest agent's answer would name a field of the protocol. False: it was not sent,
   * so no later frame of the call may go. */
  #begin<K extends ToKind>(live: Live, id: number, call: Call, kind: K, body: Body<K>): boolean {
    live.calls.set(id, call);
    this.#hold(live);
    if (call.kind !== "spawn") this.#arm(live, id, call);
    try {
      this.sendOn(live, id, kind, body, true);
      return true;
    } catch (err) {
      this.#settle(live, id);
      if (call.kind === "spawn") {
        const code = err instanceof Refusal ? spawnCode(err, body as unknown as Body<"spawn">) : "EINVAL";
        call.proc.fail(new SpawnError(call.file, code, String(err)));
      } else {
        this.#failCall(call, requestError(err, call, body));
      }
      return false;
    }
  }

  #fileOp<K extends ToKind>(
    kind: FileCall["kind"],
    path: string,
    request: K,
    body: Body<K>,
    max?: number,
  ): Promise<unknown> {
    const live = this.#ensure();
    if (live === undefined) return Promise.reject(new SpawnerGoneError("the guest agent's channel is closed"));
    return new Promise((resolve, reject) => {
      const call: FileCall = { kind, path, resolve, reject, ...(max !== undefined ? { max } : {}) };
      this.#begin(live, nextCall(live), call, request, body);
    });
  }

  /** Start (again) the time limit of a call that waits for an answer (`fileOpMs`). A stream's
   * limit is also inside its budget for the whole stream (`streamBudgetMs`): a frame re-arms the
   * limit, and never past the budget. */
  #arm(live: Live, id: number, call: TimedCall): void {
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
  killSent(live: Live | undefined, id: number): void {
    if (live === undefined || live.dead) return;
    const call = live.calls.get(id);
    if (call?.kind !== "spawn" || call.killTimer !== undefined || call.lost) return;
    call.killTimer = setTimeout(() => this.#lose(live, id, call), EXIT_AFTER_KILL_MS);
    call.killTimer.unref?.();
  }

  /** The bound after SIGKILL passed with no `exit`: the spawn's stream is lost. */
  #lose(live: Live, id: number, call: SpawnCall): void {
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

  /** Give the body of a stream read the next piece when it asked for one, and the end after the last piece. After
   * `SMALL_PIECES` a piece is a whole block, unless no more can come: a reader can be a stream that queues what it gets,
   * and each piece costs it some 200 bytes (ADR-0088). */
  #deliver(call: ReadCall): void {
    const waits = call.held.size;
    if (call.body.destroyed || !call.wanted || (waits === 0 && !call.ended)) return;
    if (waits < JOINED_BLOCK && !call.ended && call.granted > call.received) {
      if (call.smallPieces >= SMALL_PIECES) return;
      call.smallPieces++;
    }
    call.wanted = false;
    call.body.push(call.held.take() ?? null);
  }

  /** Deliver what came, after each frame of the chunk that is read now: so its small parts go as one piece. */
  #deliverSoon(live: Live, id: number, call: ReadCall): void {
    if (call.delivers) return;
    call.delivers = true;
    process.nextTick(() => {
      call.delivers = false;
      this.#deliver(call);
      this.#credit(live, id, call, call.held.size + call.body.readableLength);
    });
  }

  /** Give a stream read more credit, up to its window, when less than half of it is left. `waits` is how many bytes wait
   * for the reader. */
  #credit(live: Live | undefined, id: number, call: ReadCall, waits: number): void {
    if (live === undefined || live.dead || live.calls.get(id) !== call || call.cancelling) return;
    // No credit while a whole window waits for the reader, so the client holds at most two windows: that one, and the
    // credit out. Credit goes when half of the window is used, and never past it. Each part and each read of the body
    // looks again.
    if (waits >= Math.min(call.window, STREAM_WINDOW)) return;
    const left = call.granted - call.received;
    if (left * 2 > call.window) return;
    const give = call.window - left;
    call.granted += give;
    this.#arm(live, id, call);
    this.sendOn(live, id, "credit", { bytes: give });
  }

  /** Ask the serving side to end a stream that is open. The call stays open until its answer. */
  #cancelStream(live: Live | undefined, id: number, call: ReadCall | WriteCall): void {
    if (live === undefined || live.dead || live.calls.get(id) !== call) return;
    if (call.kind === "stream-read") {
      if (call.cancelling) return;
      call.cancelling = true;
    } else {
      if (call.failed !== undefined) return;
      call.failed = new FileOpError("ECANCELED", `stream-write ${call.path}: the write was cancelled`, call.path);
    }
    this.#arm(live, id, call);
    this.sendOn(live, id, "cancel", {});
  }

  /** Send `chunk` in parts, each only when the window has room for it. */
  async #writeChunks(live: Live | undefined, id: number, call: WriteCall, chunk: Buffer): Promise<void> {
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
      this.sendOn(live, id, "chunk", { data: part });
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
  #late(live: Live, id: number, call: TimedCall, ms: number): void {
    if (live.dead || live.calls.get(id) !== call) return;
    const what = call.kind === "env" ? "the env" : `the ${call.kind} of ${call.path}`;
    const why = `the guest agent did not answer ${what} in ${ms / 1000} s`;
    this.#settle(live, id);
    this.#failCall(call, new SpawnerGoneError(`${why}; the connection is ended (ADR-0084)`));
    this.#silent(live, why);
  }

  /** The guest agent did not answer, or did not read, in its time: end the channel. */
  #silent(live: Live, why: string): void {
    if (live.dead) return;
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
      last: 0,
      input: new FrameInput(atHarness, (start) => this.#refuses(live, start)),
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
    // A caller can hold a process or a stream of this connection long after its end.
    live.input.drop();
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

  /** Why a frame with this start is not for this client, before the rest of it is held; undefined when it is. */
  #refuses(live: Live, { call, kind }: Start): string | undefined {
    if (kind === "hello") return "a second hello";
    if (call === 0) return this.#opts.onEvent === undefined ? "an event, which this Harness does not take" : undefined;
    const open = live.calls.get(call);
    if (open === undefined) return "a frame for no open call";
    // The bound of a frame is that of its kind. So a kind that the call cannot get is refused now: it would choose
    // a bound that is not the call's.
    const name = FromGuestSchema.fields.find((f) => f.name === kind)!.localName;
    const { words, kinds }: { words: string; kinds: string[] } =
      open.kind === "spawn" || open.kind === "stream-read" || open.kind === "stream-write"
        ? FRAMES[open.kind]
        : { words: open.kind, kinds: [ANSWERS[open.kind]] };
    return name === "error" || kinds.includes(name) ? undefined : `a ${name} frame for a ${words}`;
  }

  #onData(live: Live, chunk: Buffer): void {
    let rest = chunk;
    while (!live.dead) {
      const input = live.input.next(rest);
      if (input === undefined) return;
      if ("wrong" in input) return this.#broken(live, wrongWords(input.wrong));
      rest = input.rest;
      // A throw in the handling of one frame stops this channel alone, as a bad frame does
      // (ADR-0084), and the Harness's other work goes on. The cause can be the guest agent's frame
      // or the Harness's own code that takes the answer, so the words blame neither, and the log
      // keeps the stack.
      try {
        this.#onFrame(live, input);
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

  /** One whole frame, of a call that is open, or an event that has a taker (`#refuses`). */
  #onFrame(live: Live, input: Input): void {
    const { message, refusal } = decode(FromGuestSchema, input.message, true);
    if (input.start.call === 0) return this.#onEvent(live, message?.frame, refusal);
    if (message === undefined || refusal !== undefined) return this.#broken(live, wrongWords(refusal!));
    const id = message.call;
    const call = live.calls.get(id)!;
    if (call.kind === "spawn") return this.#onSpawnFrame(live, id, call, message.frame);
    if (call.kind === "stream-read") return this.#onReadFrame(live, id, call, message.frame);
    if (call.kind === "stream-write") return this.#onWriteFrame(live, id, call, message.frame);
    return this.#onFileFrame(live, id, call, message.frame);
  }

  /** An event. Two wrong values do not end the connection (guest.proto): one in the names of a kill, which drops the
   * names, and one in a peak, which drops the peak. */
  #onEvent(live: Live, frame: Answer | undefined, refusal: Refusal | undefined): void {
    let event: GuestEvent;
    if (frame?.case === "memoryPeak" && (refusal === undefined || refusal.class === "value")) {
      event = { kind: "memory-peak", peak: refusal === undefined ? frame.value : undefined };
    } else if (
      frame?.case === "memoryKill" &&
      (refusal === undefined || (refusal.class === "value" && refusal.within("memory_kill.guard.top")))
    ) {
      event = { kind: "memory-kill", kill: frame.value, topDropped: refusal !== undefined };
    } else {
      return this.#broken(live, refusal === undefined ? "an event of no known kind" : wrongWords(refusal));
    }
    try {
      this.#opts.onEvent?.(event);
    } catch (err) {
      this.#log(
        logLine("harness", [
          ["action", "listener-threw"],
          ["error", err instanceof Error ? err.message : String(err)],
          ["msg", "an event's taker threw"],
        ]),
      );
    }
  }

  /** The one answer of a file op, of the kind that it can get (`#refuses`). */
  #onFileFrame(live: Live, id: number, call: FileCall, frame: Answer): void {
    if (frame.case === "error") {
      const { code, message } = frame.value;
      if (code !== TOO_LARGE) {
        this.#settle(live, id);
        call.reject(new FileOpError(code, message.slice(0, 4096), call.path));
        return;
      }
      if (call.max === undefined) return this.#broken(live, NO_MAX);
      this.#settle(live, id);
      const words =
        call.kind === "read"
          ? tooLargeWords(call.path, call.max)
          : `readdir ${call.path}: the folder has more than ${call.max} names`;
      call.reject(new FileOpError(TOO_LARGE, words, call.path));
      return;
    }
    let answer: unknown;
    switch (frame.case) {
      case "readResult":
        if (frame.value.data.length > call.max!) return this.#broken(live, "a read answer longer than its max");
        answer = bufferOf(frame.value.data);
        break;
      case "readdirResult":
        if (frame.value.names.length > call.max!) {
          return this.#broken(live, "a readdir answer with more names than its max");
        }
        answer = [...frame.value.names];
        break;
      case "statResult": {
        const { kind, size, mtimeMs, realpath } = frame.value;
        answer = {
          kind: STAT_KINDS[kind]!,
          size: Number(size),
          mtimeMs: Number(mtimeMs),
          realpath,
        } satisfies StatAnswer;
        break;
      }
      case "lstatResult": {
        const { size, mtimeMs, target } = frame.value;
        const kind = FILE_KINDS[frame.value.kind]!;
        if ((kind === "link") !== (target !== "")) {
          return this.#broken(live, "an lstat answer with a target and no link, or a link and no target");
        }
        answer = {
          kind,
          size: Number(size),
          mtimeMs: Number(mtimeMs),
          ...(kind === "link" ? { target } : {}),
        } satisfies LstatAnswer;
        break;
      }
      case "envResult": {
        // Own data properties alone: a name such as `__proto__` stays a name.
        const entries = Object.entries(frame.value.env);
        const total = entries.reduce((n, [k, v]) => n + Buffer.byteLength(k) + Buffer.byteLength(v) + 2, 0);
        if (total > MAX_START_ENV) return this.#broken(live, "an env answer that is too large");
        answer = Object.fromEntries(entries);
        break;
      }
      case "removeResult":
        answer = frame.value.removed;
        break;
      case "done":
        break;
    }
    this.#settle(live, id);
    call.resolve(answer);
  }

  /** The error of a stream's error frame, or why the frame is no answer to it. */
  #errorOf(call: ReadCall | WriteCall, { code, message }: { code: string; message: string }): FileOpError | string {
    if (code === TOO_LARGE) {
      if (call.kind !== "stream-read") return NO_MAX;
      return new FileOpError(TOO_LARGE, tooLargeWords(call.path, call.max), call.path);
    }
    return new FileOpError(code, message.slice(0, 4096), call.path);
  }

  /** A frame of a stream read: `readOpened`, then each `part` within the credit and the max, then `readEnd`
   * with the count of bytes sent; or `error` at any point. */
  #onReadFrame(live: Live, id: number, call: ReadCall, frame: Answer): void {
    switch (frame.case) {
      case "error": {
        const err = this.#errorOf(call, frame.value);
        if (typeof err === "string") return this.#broken(live, err);
        this.#settle(live, id);
        if (call.cancelling && err.code === "ECANCELED") {
          if (!call.opened) call.rejectOpened(err);
          return;
        }
        this.#failCall(call, err);
        return;
      }
      case "readOpened": {
        const size = Number(frame.value.size);
        if (call.opened) return this.#broken(live, "a second readOpened frame for a stream read");
        if (size > call.max) return this.#broken(live, "a readOpened frame with a size above the read's max");
        call.opened = true;
        call.resolveOpened({ size, links: Number(frame.value.links) });
        if (call.granted === call.received) this.#disarm(call);
        return;
      }
      case "part": {
        const bytes = bufferOf(frame.value.data);
        if (!call.opened) return this.#broken(live, "a part frame before its readOpened");
        if (call.received + bytes.length > call.granted)
          return this.#broken(live, "more bytes than the credit it was given");
        if (call.received + bytes.length > call.max) return this.#broken(live, "more bytes than the read's max");
        call.received += bytes.length;
        // While a cancel is in progress, its own limit stands: a frame does not move it (H-9).
        if (call.cancelling) return;
        if (call.granted === call.received) this.#disarm(call);
        else this.#arm(live, id, call);
        if (!call.body.destroyed) {
          call.held.push(bytes);
          this.#deliverSoon(live, id, call);
        }
        return;
      }
      case "readEnd": {
        if (!call.opened || Number(frame.value.total) !== call.received)
          return this.#broken(live, "a readEnd frame out of order or with a wrong count");
        this.#settle(live, id);
        if (!call.cancelling) {
          call.ended = true;
          this.#deliverSoon(live, id, call);
        }
        return;
      }
    }
  }

  /** A frame of a stream write: `writeOpened`, then a `wrote` for each chunk with the count in all, then
   * `writeEnd` with the count after the close; or `error` at any point. */
  #onWriteFrame(live: Live, id: number, call: WriteCall, frame: Answer): void {
    switch (frame.case) {
      case "error": {
        const err = this.#errorOf(call, frame.value);
        if (typeof err === "string") return this.#broken(live, err);
        this.#settle(live, id);
        this.#failCall(call, err);
        return;
      }
      case "writeOpened": {
        if (call.opened) return this.#broken(live, "a second writeOpened frame for a stream write");
        call.opened = true;
        if (call.sent === call.acked && !call.closing) this.#disarm(call);
        call.onOpened?.();
        return;
      }
      case "wrote": {
        // The answer of the first chunk that has none: its bytes, and those of each chunk before it.
        if (!call.opened || Number(frame.value.total) !== call.ends[0]) {
          return this.#broken(live, "a wrote frame out of order or with a wrong count");
        }
        call.acked = call.ends.shift()!;
        // While a cancel is in progress (`failed`), its own limit stands.
        if (call.failed === undefined) {
          if (call.acked === call.sent && !call.closing) this.#disarm(call);
          else this.#arm(live, id, call);
        }
        call.onRoom?.();
        return;
      }
      case "writeEnd": {
        if (!call.closing || call.ends.length > 0 || Number(frame.value.total) !== call.sent)
          return this.#broken(live, "a writeEnd frame out of order or with a wrong count");
        this.#settle(live, id);
        call.onClosed?.(undefined, call.sent);
        return;
      }
    }
  }

  /** A frame of a process: `started`, then its output, then `exit`; or `error` at any point. The order is checked for a
   * lost spawn too, and its caller gets nothing of it. */
  #onSpawnFrame(live: Live, id: number, call: SpawnCall, frame: Answer): void {
    switch (frame.case) {
      case "error": {
        const { code, message } = frame.value;
        if (code === TOO_LARGE) return this.#broken(live, NO_MAX);
        this.#settle(live, id);
        if (call.lost) return;
        if (call.state === "starting") {
          call.proc.fail(new SpawnError(call.file, code, message.slice(0, 4096)));
          return;
        }
        // In the place of `exit`: the guest agent could not do what a frame of the call said.
        const why = `the guest agent ended ${call.file.slice(0, 200)} with ${code} in the place of its exit, because of a frame that it could not take`;
        call.proc.fail(new SpawnerGoneError(why));
        return;
      }
      case "started": {
        if (call.state !== "starting") return this.#broken(live, "a second started frame for a process");
        call.state = "running";
        if (!call.lost) call.proc.markStarted(frame.value.pid);
        return;
      }
      case "output": {
        if (call.state !== "running") return this.#broken(live, "output before its process started");
        // A lost spawn has no handlers.
        const { stream, data } = frame.value;
        const handler = stream === OutputStream.STDOUT ? call.handlers.onStdout : call.handlers.onStderr;
        const bytes = bufferOf(data);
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
        this.#settle(live, id);
        if (call.lost) return;
        // `unknown`: neither a code nor a signal, which no caller takes as success.
        const { end } = frame.value;
        call.proc.markExited({
          code: end.case === "code" ? end.value : null,
          signal: end.case === "signal" ? (end.value as NodeJS.Signals) : null,
        });
        return;
      }
    }
  }

  #settle(live: Live, id: number): void {
    const call = live.calls.get(id);
    if (call !== undefined && call.kind !== "spawn" && call.timer !== undefined) clearTimeout(call.timer);
    if (call?.kind === "spawn" && call.killTimer !== undefined) clearTimeout(call.killTimer);
    live.calls.delete(id);
    this.#hold(live);
  }
}

/** The most bytes of an env that a spawner answers, each name and value with 2 bytes more (guest.proto): a whole env
 * that a program can start with. The definition bounds the names, each value and their count. */
export const MAX_START_ENV = 2 * 1024 * 1024;

/** The number of the next call on `live`. 0 with no channel: the call is not sent. */
function nextCall(live: Live | undefined): number {
  return live === undefined ? 0 : ++live.last;
}

/** The longest path of a request, and the longest root or path beneath a root, in bytes (guest.proto). */
const MAX_PATH = 65_536;
const MAX_PATH_BENEATH = 4096;
/** The most arguments, the most variables, and the most bytes of one of them (guest.proto, Spawn). */
const MAX_ARGV = 1_048_576;
const MAX_ENV = 65_536;
const MAX_TEXT = 1024 * 1024;

/** The error of a file op whose request, with the fields `body`, the guest protocol does not take. */
function requestError(err: unknown, { kind, path }: TimedCall, body: object): FileOpError {
  const op = kind === "read" || kind === "write" ? "open" : kind;
  const fail = (code: string, words: string) => new FileOpError(code, `${op} ${path}: ${words}`, path);
  if (kind === "write" && err instanceof Refusal && (err.class === "length" || err.within("write.data"))) {
    return fail("EFBIG", `one write takes at most ${sizeWords(MAX_READ)}`);
  }
  const { root, ...rest } = body as Record<string, unknown>;
  const longest = Math.max(...Object.values(rest).map((v) => (typeof v === "string" ? Buffer.byteLength(v) : 0)));
  if (root === undefined) {
    // Linux's own code for a path that is too long, as for a shorter one that Linux refuses.
    if (longest > MAX_PATH) return fail("ENAMETOOLONG", "file name too long");
    return fail("EINVAL", "a path must be absolute, with no NUL");
  }
  if (err instanceof Refusal && err.paths.some((p) => p.endsWith(".root"))) {
    return fail("EINVAL", `the root must be an absolute, clean path of at most ${MAX_PATH_BENEATH} bytes`);
  }
  if (longest > MAX_PATH_BENEATH) return fail("EINVAL", `a path beneath a root has at most ${MAX_PATH_BENEATH} bytes`);
  return fail("EINVAL", "a path beneath a root must be relative, with no empty part, `.` or `..`, and no NUL");
}

/** The errno of a spawn that the guest protocol does not take: Linux's own E2BIG when an argument or a variable is too
 * long, or when there are too many, as for a shorter one that Linux refuses, and EINVAL for each other wrong value. */
function spawnCode(refusal: Refusal, { argv, env }: Body<"spawn">): string {
  if (refusal.class === "length") return "E2BIG";
  const names = Object.keys(env);
  const texts = [...argv, ...names, ...Object.values(env)];
  const large =
    argv.length > MAX_ARGV || names.length > MAX_ENV || texts.some((text) => Buffer.byteLength(text) > MAX_TEXT);
  const sized = refusal.paths.every((p) => ["spawn.argv", "spawn.env", "spawn.env.key"].includes(p));
  const wrong = texts.some((text) => text.includes("\0")) || names.some((name) => name === "" || name.includes("="));
  return large && sized && !wrong ? "E2BIG" : "EINVAL";
}

/** Why a frame of the guest agent is not taken, for a sentence that starts with "the guest agent sent". It holds
 * nothing of the frame. */
function wrongWords(wrong: Wrong): string {
  if (typeof wrong === "string") return wrong;
  const at = wrong.paths.filter((p) => p !== "").join(", ");
  return `a frame that the guest protocol refuses (${wrong.class}${at === "" ? "" : `: ${at}`})`;
}

/** The bytes of a field as a Buffer. They share the memory of the frame, which is a buffer of its own. */
function bufferOf(data: Uint8Array): Buffer {
  return Buffer.from(data.buffer, data.byteOffset, data.length);
}

const STAT_KINDS: Partial<Record<StatKind, StatAnswer["kind"]>> = {
  [StatKind.FILE]: "file",
  [StatKind.DIRECTORY]: "directory",
  [StatKind.OTHER]: "other",
};
const FILE_KINDS: Partial<Record<FileKind, LstatAnswer["kind"]>> = {
  [FileKind.FILE]: "file",
  [FileKind.DIRECTORY]: "directory",
  [FileKind.LINK]: "link",
  [FileKind.OTHER]: "other",
};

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
