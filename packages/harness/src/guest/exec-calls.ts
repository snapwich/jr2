// The calls of an exec (ADR-0067, ADR-0090): the program of a Machine's `command` Effect, and each
// program and each file call of a Script with no `pin`. They run in the Workspace's Sandbox through
// the guest agent, as the Agent's `bash` runs, with the same env — the Stand-ins the `workspace()`
// grants, and no credential of their own (`children.ts`, ADR-0084) — and the plain variables of the
// call over it. The routes and the shapes are in `@jr2/agent-protocol/wire`, and server/app.ts serves
// them. A `worktree()` has an exec of its own (exec.ts).
//
// The claims, each a test in exec-calls.test.ts:
//
//   1. argv, never shell text: `argv[0]` is started with no shell.
//   2. A call runs once in this process. A second start of a known number runs nothing. A restarted
//      Harness knows no call, so the Orchestrator never sends a start again that may have reached one.
//   3. The process group ends with the program: its timeout, a kill, and the exit of its top process
//      each SIGKILL the group.
//   4. `stdout` and `stderr` are apart, and each is bounded: a longer one keeps its first half and its
//      last half of the bound. The stream for the feed has both, in the order of their arrival.
//   5. The reason of a program that did not start is this process's word, apart from the output.
//   6. A kill and a delete hold whatever order they arrive in. The Effect's state can exit while the
//      start is on the wire, so each leaves a mark, and a start that comes after it runs nothing (D1).
//   7. At most `MAX_EXEC_PROGRAMS` programs of one Effect run at one time.
//   8. The outputs of all calls have one bound together, because the Harness has one memory for the Turns and the Effects of
//      its Workspace (ADR-0060, ADR-0067). A call counts with the most that it can write until it ends, and then with what it
//      wrote. An output that was read goes when a start needs its room. No output that nobody has read goes for that: the
//      start then starts nothing, and it is asked again.
//   9. The content of a write and the stdin of a program go to the guest agent when its connection has room for them, so
//      large ones that start at one moment do not end that connection (ADR-0084).

import { posix } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  MAX_EXEC_PROGRAMS,
  MAX_EXEC_STREAM_CHARACTERS,
  type ExecAnswer,
  type ExecCall,
  type ExecCallState,
  type ExecStream,
} from "@jr2/agent-protocol/wire";
import type { ChildPolicy } from "./children.ts";
import { JoinedBytes } from "../lib/joined-bytes.ts";
import { JoinedText } from "../lib/joined-text.ts";
import {
  FileOpError,
  SpawnerGoneError,
  SpawnLostError,
  STDIN_PART,
  thereIn,
  TOO_LARGE,
  type Spawned,
} from "./spawner.ts";

/** Characters of stream that a program keeps for a reader behind it: past this the oldest are dropped. */
const DEFAULT_MAX_STREAM = 1 << 20;
/** The settled calls kept for a reader that has not read them yet: past it the oldest go. */
const DEFAULT_KEEP_SETTLED = 64;
/** The most bytes of the outputs of all calls (claim 8). Never less than the most of one call, 2 x 16 MiB, or that call
 * could never start. The memory limit of the `harness` container is measured with this number (ADR-0060). */
const DEFAULT_HELD_BYTES = 64 << 20;
/** After this time a settled call that nobody read can go to make room: a reader reads in seconds, or it is gone. */
const DEFAULT_UNREAD_MS = 10 * 60_000;
/** The ended Effects whose mark is kept, so that a late start runs nothing. */
const KEEP_ENDED = 4096;
/** The longest wait of a timer of Node: a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type Program = Extract<ExecCall, { call: "program" }>;
type Ran = { stdout: number; stderr: number; cut: boolean };

type Call = {
  child?: Spawned;
  stream: JoinedText;
  out: Bounded;
  err: Bounded;
  state: ExecCallState;
  bytes: readonly Uint8Array[];
  /** The most bytes that it can write. */
  most: number;
  program: boolean;
  /** Why this side ended the program. */
  ended?: "timeout" | "killed";
  /** It was deleted: no reader waits for it. */
  dropped?: true;
  /** Its place in the order in which the calls settled. */
  order?: number;
  /** A reader got its answer. */
  wasRead?: true;
  settledAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  waiters: Set<() => void>;
};

type Effect = {
  calls: Map<number, Call>;
  /** The calls that were deleted: a start of one runs nothing. */
  gone: Set<number>;
  /** The Effect ended: a start of any call runs nothing. */
  ended: boolean;
};

export type ExecCallsOptions = {
  /** How each program starts, and where each file call works: in the domain (ADR-0076). */
  children: ChildPolicy;
  /** The place of a call that names no Worktree. */
  workRoot?: string;
  maxStream?: number;
  keepSettled?: number;
  heldBytes?: number;
  unreadMs?: number;
};

/** Every call of an exec that this Harness process runs or has settled. */
export class ExecCalls {
  readonly #effects = new Map<string, Effect>();
  readonly #children: ChildPolicy;
  readonly #workRoot: string;
  readonly #maxStream: number;
  readonly #keepSettled: number;
  readonly #heldBytes: number;
  readonly #unreadMs: number;
  #settled = 0;

  constructor(opts: ExecCallsOptions) {
    this.#children = opts.children;
    this.#workRoot = opts.workRoot ?? "/work";
    this.#maxStream = opts.maxStream ?? DEFAULT_MAX_STREAM;
    this.#keepSettled = opts.keepSettled ?? DEFAULT_KEEP_SETTLED;
    this.#heldBytes = opts.heldBytes ?? DEFAULT_HELD_BYTES;
    this.#unreadMs = opts.unreadMs ?? DEFAULT_UNREAD_MS;
  }

  /** Start call `n` of the Effect `id`. `exists`: this process holds it, or a kill or a delete came
   * before it, and nothing starts. `busy`: too many programs of the Effect run now, or the outputs of
   * the calls leave no room for this one. */
  start(id: string, n: number, req: ExecCall, bytes: Uint8Array): "started" | "exists" | "busy" {
    const effect = this.#effect(id);
    if (effect.ended || effect.gone.has(n) || effect.calls.has(n)) return "exists";
    if (req.call === "program") {
      const running = [...effect.calls.values()].filter((c) => c.program && c.state.state === "running");
      if (running.length >= MAX_EXEC_PROGRAMS) return "busy";
    }
    const most = req.call === "program" ? 2 * req.maxOutput : req.call === "read" ? req.maxOutput : 0;
    if (!this.#room(most)) return "busy";
    const call = this.#newCall(req.call === "program" ? req.maxOutput : 1, req.call === "program", most);
    effect.calls.set(n, call);
    void this.#run(call, req, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).catch((err: unknown) =>
      this.#settle(call, {
        state: "unknown",
        reason: `the Harness failed: ${err instanceof Error ? err.message : String(err)}`,
      }),
    );
    return "started";
  }

  /** The state of a call, and the bytes of its answer. With `waitMs`, it waits for the end of a call
   * that runs. Undefined: this process does not know the call. */
  async read(
    id: string,
    n: number,
    waitMs = 0,
  ): Promise<{ state: ExecCallState; bytes: readonly Uint8Array[] } | undefined> {
    const call = this.#call(id, n);
    if (call?.state.state === "running" && waitMs > 0) await this.#wait(call, waitMs, () => false);
    // A delete can come during the wait.
    const now = this.#call(id, n);
    if (now === undefined) return undefined;
    if (now.state.state !== "running") now.wasRead = true;
    return { state: now.state, bytes: now.bytes };
  }

  /** What a program wrote from `offset` on (absent: from the end). With `waitMs`, a read that has
   * nothing new waits for output or for the end. Undefined: this process does not know the call. */
  async stream(
    id: string,
    n: number,
    opts: { offset?: number; waitMs?: number } = {},
  ): Promise<ExecStream | undefined> {
    const first = this.#call(id, n);
    if (first === undefined) return undefined;
    const offset = opts.offset ?? first.stream.end;
    if (offset >= first.stream.end && first.state.state === "running" && (opts.waitMs ?? 0) > 0) {
      await this.#wait(first, opts.waitMs!, () => first.stream.end > offset);
    }
    const call = this.#call(id, n);
    if (call === undefined) return undefined;
    const from = Math.max(offset, call.stream.start);
    let stream = call.stream.from(from);
    if (stream.length > MAX_EXEC_STREAM_CHARACTERS) {
      const last = stream.charCodeAt(MAX_EXEC_STREAM_CHARACTERS - 1);
      // Never half of a surrogate pair.
      stream = stream.slice(0, MAX_EXEC_STREAM_CHARACTERS - (last >= 0xd800 && last <= 0xdbff ? 1 : 0));
    }
    const next = from + stream.length;
    return {
      stream,
      next,
      ...(from > offset ? { dropped: from - offset } : {}),
      ended: call.state.state !== "running" && next >= call.stream.end,
    };
  }

  /** Kill the process group of a program. True when this kill ended it, or kept it from starting. A
   * call that this process does not know is killed before its start arrived: it is kept as `killed`,
   * so that start runs nothing. */
  kill(id: string, n: number): boolean {
    const effect = this.#effect(id);
    if (effect.ended || effect.gone.has(n)) return false;
    let call = effect.calls.get(n);
    if (call === undefined) {
      call = this.#newCall(1, true);
      effect.calls.set(n, call);
      this.#settleProgram(call, { outcome: "killed", signal: "SIGKILL" });
      return true;
    }
    if (!call.program || call.state.state !== "running") return false;
    call.ended ??= "killed";
    // Still in its checks (`#placeFault`): it settles `killed`, and nothing runs.
    call.child?.signal("SIGKILL");
    return true;
  }

  /** Forget a call, and kill its program if it runs. A start that comes after it runs nothing. */
  forget(id: string, n: number): void {
    const effect = this.#effect(id);
    if (effect.ended) return;
    this.#drop(effect, n);
    effect.gone.add(n);
  }

  /** The Effect ended: forget each call of it, and start none that comes after. */
  forgetAll(id: string): void {
    const effect = this.#effect(id);
    for (const n of [...effect.calls.keys()]) this.#drop(effect, n);
    effect.gone.clear();
    effect.ended = true;
    // The newest marks are the ones that a start can still meet.
    this.#effects.delete(id);
    this.#effects.set(id, effect);
    const ended = [...this.#effects].filter(([, e]) => e.ended);
    for (const [old] of ended.slice(0, Math.max(0, ended.length - KEEP_ENDED))) this.#effects.delete(old);
  }

  #effect(id: string): Effect {
    let effect = this.#effects.get(id);
    if (effect === undefined) {
      effect = { calls: new Map(), gone: new Set(), ended: false };
      this.#effects.set(id, effect);
    }
    return effect;
  }

  #call(id: string, n: number): Call | undefined {
    return this.#effects.get(id)?.calls.get(n);
  }

  #newCall(maxOutput: number, program: boolean, most = 0): Call {
    return {
      stream: new JoinedText(this.#maxStream),
      out: new Bounded(maxOutput),
      err: new Bounded(maxOutput),
      state: { state: "running" },
      bytes: [],
      most,
      program,
      waiters: new Set(),
    };
  }

  #drop(effect: Effect, n: number): void {
    const call = effect.calls.get(n);
    if (call === undefined) return;
    effect.calls.delete(n);
    call.dropped = true;
    if (call.program && call.state.state === "running") {
      call.ended ??= "killed";
      call.child?.signal("SIGKILL");
    }
    this.#wake(call);
  }

  async #run(call: Call, req: ExecCall, bytes: Buffer): Promise<void> {
    const fault = await this.#placeFault(req);
    if (req.call === "program") return this.#start(call, req, bytes, fault);
    // Deleted during the check: no reader waits for it, and it does nothing.
    if (call.dropped) return;
    if (fault !== undefined) return this.#answer(call, { call: "failed", error: "ENOENT", reason: fault });
    const path = this.#pathOf(req, req.path);
    const files = this.#children.spawner;
    try {
      if (req.call === "read") {
        const data = await files.read(path, { max: req.maxOutput });
        this.#answer(call, { call: "read", size: data.length }, [data]);
      } else if (req.call === "write") {
        await this.#write(call, path, bytes).catch(async (err: unknown) => {
          if (call.dropped || !(err instanceof FileOpError) || err.code !== "ENOENT") throw err;
          // The write is first, so a folder that is a link stays usable: `mkdir` follows none.
          await files.mkdir("/", posix.dirname(path).slice(1));
          await this.#write(call, path, bytes);
        });
        this.#answer(call, { call: "write" });
      } else {
        const exists = await files.stat(path).then(
          () => true,
          (err: unknown) => {
            if (err instanceof FileOpError && (err.code === "ENOENT" || err.code === "ENOTDIR")) return false;
            throw err;
          },
        );
        this.#answer(call, { call: "exists", exists });
      }
    } catch (err) {
      if (!(err instanceof FileOpError)) {
        const why = err instanceof Error ? err.message : String(err);
        return this.#settle(call, { state: "unknown", reason: `the guest agent gave no answer: ${why}` });
      }
      const reason =
        err.code === TOO_LARGE && req.call === "read"
          ? `${req.path} is longer than ${req.maxOutput} bytes`
          : err.message;
      this.#answer(call, { call: "failed", error: err.code, reason });
    }
  }

  /** Write a file when the connection has room for its content. A call that was deleted writes nothing. */
  async #write(call: Call, path: string, bytes: Buffer): Promise<void> {
    const files = this.#children.spawner;
    let written: Promise<void> | undefined;
    await files.whenRoom(bytes.length, () => {
      if (!call.dropped) written = files.write(path, bytes);
    });
    await written;
  }

  /** Send the stdin of a program in parts, each when the connection has room for it, and close it. The rest does not go to
   * a program that ended or that this side killed. */
  async #feed(call: Call, child: Spawned, stdin: Buffer): Promise<void> {
    const takes = (): boolean => call.state.state === "running" && call.ended === undefined;
    for (let at = 0; at < stdin.length && takes(); at += STDIN_PART) {
      const part = stdin.subarray(at, at + STDIN_PART);
      await this.#children.spawner.whenRoom(part.length, () => {
        if (takes()) child.write(part);
      });
    }
    child.end();
  }

  #pathOf(req: ExecCall, path: string): string {
    return posix.resolve(req.worktree ?? this.#workRoot, path);
  }

  /** Why a call cannot work in its folder, or undefined. The checks are in the domain: the folder is
   * the Sandbox's, not this process's (ADR-0084). */
  async #placeFault(req: ExecCall): Promise<string | undefined> {
    const files = this.#children.spawner;
    const { worktree } = req;
    try {
      if (worktree !== undefined) {
        if (!(await thereIn(files, worktree))) return `no folder ${worktree}: cut the Worktree first`;
        if (!(await thereIn(files, `${worktree}/.git`))) return `${worktree} is a folder, and no Worktree root`;
      }
      if (req.call !== "program") return undefined;
      const cwd = this.#pathOf(req, req.cwd ?? ".");
      const folder = await files.stat(cwd).catch((err: unknown) => {
        if (err instanceof FileOpError) return undefined;
        throw err;
      });
      return folder?.kind === "directory" ? undefined : `no folder ${cwd}`;
    } catch (err) {
      // The guest agent went away before it answered: nothing ran.
      return `could not check the folder: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  #start(call: Call, req: Program, stdin: Buffer, fault: string | undefined): void {
    if (call.ended === "killed") return this.#settleProgram(call, { outcome: "killed", signal: "SIGKILL" });
    if (fault !== undefined) return this.#answer(call, { call: "program", outcome: "not-started", reason: fault });
    const out = new StringDecoder("utf8");
    const err = new StringDecoder("utf8");
    const wrote = (to: Bounded, decoder: StringDecoder) => (bytes: Buffer) => {
      if (call.state.state !== "running") return;
      to.push(bytes);
      call.stream.push(decoder.write(bytes));
      this.#wake(call);
    };
    // The Agent's processes are the kernel's first choice at the memory limit, never the Harness
    // (ADR-0061), as each `bash` call is.
    const child = this.#children.spawner.spawn(
      {
        argv: req.argv,
        env: { ...this.#children.env, ...req.env },
        cwd: this.#pathOf(req, req.cwd ?? "."),
        oomScoreAdj: 1000,
        ...(req.stdin ? { stdin: true } : {}),
      },
      { onStdout: wrote(call.out, out), onStderr: wrote(call.err, err) },
    );
    call.child = child;
    if (req.stdin) void this.#feed(call, child, stdin);
    call.timer = setTimeout(
      () => {
        call.ended ??= "timeout";
        child.signal("SIGKILL");
      },
      Math.min(req.timeoutMs, MAX_TIMER_MS),
    );
    call.timer.unref?.();
    child.exited.then(
      ({ code, signal }) => {
        // Its top process ended: end the group with it, so nothing it started outlives it.
        child.signal("SIGKILL");
        if (call.ended === "timeout") this.#settleProgram(call, { outcome: "timeout" });
        else if (signal !== null) this.#settleProgram(call, { outcome: "killed", signal });
        else if (code !== null) this.#settleProgram(call, { outcome: "exited", code });
        else {
          const reason = "the program ended, and the guest agent could not read its exit code";
          this.#settle(call, { state: "unknown", reason });
        }
      },
      (e: Error) => {
        // Killed, and its exit did not come in the spawner's bound: it settles as the kill that this
        // side sent, so the Effect's timeout is kept (TH-1, E-5).
        if (e instanceof SpawnLostError && call.ended !== undefined) {
          if (call.ended === "timeout") this.#settleProgram(call, { outcome: "timeout" });
          else this.#settleProgram(call, { outcome: "killed", signal: "SIGKILL" });
        } else if (e instanceof SpawnerGoneError) {
          this.#settle(call, {
            state: "unknown",
            reason: `the connection to the guest agent ended while the program ran: ${e.message}`,
          });
        } else if (call.ended === "killed") this.#settleProgram(call, { outcome: "killed", signal: "SIGKILL" });
        else {
          const reason = `could not start ${req.argv[0]}: ${e.message}`;
          this.#answer(call, { call: "program", outcome: "not-started", reason });
        }
      },
    );
  }

  #settleProgram(
    call: Call,
    end: { outcome: "exited"; code: number } | { outcome: "timeout" } | { outcome: "killed"; signal: string },
  ): void {
    if (call.state.state !== "running") return;
    const stdout = call.out.take();
    const stderr = call.err.take();
    const ran: Ran = { stdout: stdout.length, stderr: stderr.length, cut: call.out.cut || call.err.cut };
    this.#answer(call, { call: "program", ...end, ...ran }, [stdout, stderr]);
  }

  #answer(call: Call, answer: ExecAnswer, bytes: readonly Uint8Array[] = []): void {
    this.#settle(call, { state: "settled", answer }, bytes);
  }

  #settle(call: Call, state: ExecCallState, bytes: readonly Uint8Array[] = []): void {
    if (call.state.state !== "running") return;
    clearTimeout(call.timer);
    call.state = state;
    call.bytes = bytes;
    call.child = undefined;
    call.order = this.#settled++;
    call.settledAt = performance.now();
    this.#wake(call);
    this.#bound();
  }

  /** The settled calls, the oldest first. */
  #settledCalls(): Array<{ effect: Effect; n: number; call: Call }> {
    return [...this.#effects.values()]
      .flatMap((effect) => [...effect.calls].map(([n, call]) => ({ effect, n, call })))
      .filter(({ call }) => call.order !== undefined)
      .sort((a, b) => a.call.order! - b.call.order!);
  }

  /** Keep the newest settled calls for a reader behind; the oldest go first, and each leaves a mark. */
  #bound(): void {
    const settled = this.#settledCalls();
    for (const { effect, n } of settled.slice(0, Math.max(0, settled.length - this.#keepSettled))) {
      effect.calls.delete(n);
      effect.gone.add(n);
    }
  }

  /** Is there room for the output of one more call? A settled call goes for it when it was read, or when its reader did
   * not come: the Orchestrator reads an answer one time, and again only when the first read failed. */
  #room(most: number): boolean {
    let held = [...this.#effects.values()].flatMap((e) => [...e.calls.values()]).reduce((sum, c) => sum + heldOf(c), 0);
    if (held + most <= this.#heldBytes) return true;
    const old = performance.now() - this.#unreadMs;
    for (const { effect, n, call } of this.#settledCalls()) {
      if (!call.wasRead && call.settledAt! > old) continue;
      effect.calls.delete(n);
      effect.gone.add(n);
      held -= heldOf(call);
      if (held + most <= this.#heldBytes) return true;
    }
    return false;
  }

  /** Wait until the call ends, is deleted, or `done`, at most `waitMs`. */
  async #wait(call: Call, waitMs: number, done: () => boolean): Promise<void> {
    const until = Date.now() + waitMs;
    while (call.state.state === "running" && !call.dropped && !done()) {
      const rest = until - Date.now();
      if (rest <= 0) return;
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          clearTimeout(timer);
          call.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, rest);
        call.waiters.add(wake);
      });
    }
  }

  #wake(call: Call): void {
    for (const wake of [...call.waiters]) wake();
  }
}

const heldOf = (call: Call): number =>
  call.order === undefined ? call.most : call.bytes.reduce((n, part) => n + part.length, 0);

/** The bytes of one stream, to a bound: a longer stream keeps its first half and its last half. */
class Bounded {
  readonly #first: number;
  readonly #last: number;
  readonly #head = new JoinedBytes();
  readonly #rest = new JoinedBytes();
  #size = 0;

  constructor(max: number) {
    this.#first = Math.floor(max / 2);
    this.#last = max - this.#first;
  }

  get cut(): boolean {
    return this.#size > this.#first + this.#last;
  }

  push(bytes: Buffer): void {
    const n = Math.min(bytes.length, Math.max(0, this.#first - this.#size));
    this.#size += bytes.length;
    if (n > 0) this.#head.push(bytes.subarray(0, n));
    if (n === bytes.length) return;
    this.#rest.push(bytes.subarray(n));
    this.#rest.dropTo(this.#last);
  }

  /** What is kept, and it is kept no more. */
  take(): Buffer {
    const rest = this.#rest.takeAll();
    return Buffer.concat([this.#head.takeAll(), rest.subarray(Math.max(0, rest.length - this.#last))]);
  }
}
