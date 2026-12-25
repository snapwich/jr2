// The `claude` process of a guest harness (ADR-0086): the Agent SDK's `spawnClaudeCodeProcess`, over
// the guest agent (ADR-0076, ADR-0084). The SDK runs in the Harness; `claude` runs in the Sandbox, in
// the Turn's Worktree, and the SDK speaks to it over its stdin and stdout, which the guest agent
// carries. The Spawn has `guest_harness`, so the guest agent's memory guard spares the process
// itself and kills its descendants as before, unless the process itself holds the memory (ADR-0061).
// The process is tied to the guest agent's connection: a Harness that loses the connection has lost the stream, so the process ends with it.
//
// Also here: the check of `claude --version` at the first Turn of a guest harness in a Sandbox, and
// the end of a process (SIGTERM, then SIGKILL).

import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk/core";
import type { ChildPolicy } from "../guest/children.ts";
import { ClaudeLineFilter } from "./claude-line-filter.ts";
import { JOINED_BLOCK, JoinedBytes } from "../lib/joined-bytes.ts";
import { EXIT_AFTER_KILL_MS, SpawnError, SpawnLostError, type Spawned, type SpawnExit } from "../guest/spawner.ts";

/**
 * The versions of `claude` that the pinned Agent SDK (0.3.346, built with Claude Code 2.1.346)
 * supports. The SDK states no range. It states the oldest Claude Code of each launch option that it
 * uses: `settingsDelivery: 'initialize'` needs 2.1.327, and `mcpServersDelivery: 'initialize'` needs
 * 2.1.326. So the floor is 2.1.327, and the range ends before the next major version of the version
 * that the SDK was built with: a major version can change the protocol. A bump of the SDK reads this
 * again (a test holds the SDK's `claudeCodeVersion` inside the range).
 */
export const CLAUDE_VERSIONS = { floor: [2, 1, 327], below: [3, 0, 0] } as const;

/** The range, in words. */
export function claudeRangeText(): string {
  return `${CLAUDE_VERSIONS.floor.join(".")} or newer, below ${CLAUDE_VERSIONS.below.join(".")}`;
}

/** Why the output of `claude --version` is not a version in the range, or undefined. */
export function claudeVersionFault(output: string): string | undefined {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  const range = claudeRangeText();
  if (!found) {
    return `\`claude --version\` in the Sandbox said ${JSON.stringify(output.trim().slice(0, 200))}, which is no version; jr2 needs ${range} (ADR-0086)`;
  }
  const v = [Number(found[1]), Number(found[2]), Number(found[3])];
  if (compare(v, CLAUDE_VERSIONS.floor) < 0 || compare(v, CLAUDE_VERSIONS.below) >= 0) {
    return `the Sandbox Image has claude ${v.join(".")}, and jr2 needs ${range}: install a claude in that range in the Sandbox Image (ADR-0086)`;
  }
  return undefined;
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** How long `claude --version` may take. */
const VERSION_MS = 30_000;

/**
 * Run `claude --version` in the Sandbox, through the guest agent: the version found, or a throw whose
 * text names what was found and the range. A Sandbox Image with no `claude` fails here, before a token
 * is made or a model is asked.
 */
export async function checkClaudeVersion(children: ChildPolicy, cwd: string): Promise<string> {
  let out = "";
  const proc = children.spawner.spawn(
    { argv: ["claude", "--version"], env: children.env, cwd },
    { onStdout: (chunk) => void (out = (out + chunk.toString("utf8")).slice(0, 4096)) },
  );
  const timer = setTimeout(() => proc.signal("SIGKILL"), VERSION_MS);
  let exit: SpawnExit;
  try {
    exit = await proc.exited;
  } catch (err) {
    if (err instanceof SpawnError && err.code === "ENOENT") {
      throw new Error(
        `the Sandbox Image has no claude program on its PATH, and an Agent with a guest harness needs ${claudeRangeText()} (ADR-0086)`,
      );
    }
    // Killed at its time limit, and its exit did not come in the spawner's bound after SIGKILL.
    if (err instanceof SpawnLostError) {
      throw new Error(`\`claude --version\` in the Sandbox did not end within ${VERSION_MS / 1000} s: ${err.message}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (exit.code !== 0) {
    if (exit.code === 127) {
      throw new Error(
        `the Sandbox Image has no claude program on its PATH, and an Agent with a guest harness needs ${claudeRangeText()} (ADR-0086)`,
      );
    }
    throw new Error(
      `\`claude --version\` in the Sandbox ended with ${exit.code ?? exit.signal}, and said ${JSON.stringify(out.trim().slice(0, 200))}; jr2 needs ${claudeRangeText()} (ADR-0086)`,
    );
  }
  const fault = claudeVersionFault(out);
  if (fault) throw new Error(fault);
  return /(\d+\.\d+\.\d+)/.exec(out)![1]!;
}

/** How long a process has after SIGTERM before SIGKILL. */
export const END_GRACE_MS = 5_000;

/** How many bytes of stdout wait for the SDK before the Harness pauses the process. */
const PAUSE_AT = 64 * 1024;

/**
 * The most bytes of stdout that wait for the SDK (ADR-0086). What the guest agent sent before the Pause reached it still
 * comes, and that is at most what the two sockets of the connection hold: about 10 MiB with Linux's own limits. So more
 * than this comes only from a guest agent that does not obey a Pause, and the process ends.
 */
export const MAX_UNREAD = 16 * 1024 * 1024;

/** A `claude` process in the Sandbox, as the Agent SDK takes it (`SpawnedProcess`). */
export class GuestClaudeProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly exited: Promise<SpawnExit>;
  #settle!: (exit: SpawnExit) => void;
  #killed = false;
  #exitCode: number | null = null;
  #signalCode: NodeJS.Signals | null = null;
  #ended = false;
  #spawned: Spawned;
  /** The end of stderr, for the log and for a failure's text. */
  stderrTail = "";
  /** Why the Harness ended the process for its stdout: a line above a bound of the filter, or more bytes than
   * `MAX_UNREAD` that wait. */
  fault: string | undefined;
  /** The filter of stdout: the SDK reads no string above its bound, and no line above its bounds. */
  readonly #filter: ClaudeLineFilter;
  /** What the filter gave and `stdout` did not take. `stdout` holds one piece at a time. */
  readonly #held = new JoinedBytes();
  /** The end of a line is in `#held`. */
  #line = false;
  /** `stdout` asked for bytes, and got none since. */
  #wanted = false;
  #paused = false;

  constructor(spawned: Spawned, filter: ClaudeLineFilter = new ClaudeLineFilter()) {
    super();
    this.#spawned = spawned;
    this.#filter = filter;
    this.stdin = new Writable({
      write: (chunk: Buffer | string, _enc, done) => {
        spawned.write(chunk);
        done();
      },
      final: (done) => {
        spawned.end();
        done();
      },
    });
    this.stdout = new Readable({
      // It asks for the next piece when it holds none.
      highWaterMark: 1,
      read: () => {
        this.#wanted = true;
        this.#deliver();
      },
      destroy: (err, done) => {
        this.#held.clear();
        done(err);
      },
    });
    this.exited = new Promise((resolve) => (this.#settle = resolve));
    spawned.exited.then(
      (exit) => {
        if (this.#ended) return;
        this.#exitCode = exit.code;
        this.#signalCode = exit.signal;
        this.#finish(exit);
      },
      (err: unknown) => {
        if (this.#ended) return;
        const error = err instanceof Error ? err : new Error(String(err));
        if (this.listenerCount("error") > 0) this.emit("error", error);
        this.#finish({ code: null, signal: null });
      },
    );
  }

  /** The process ended, or its stream is lost: once. */
  #finish(exit: SpawnExit): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#deliver();
    this.emit("exit", exit.code, exit.signal);
    this.#settle(exit);
  }

  /** Bytes of the process's stdout, from the spawner: through the filter (`claude-line-filter.ts`). */
  out(chunk: Buffer): void {
    if (this.#ended || this.fault !== undefined || this.stdout.destroyed) return;
    const bytes = this.#filter.write(chunk);
    this.fault = this.#filter.fault;
    if (this.fault === undefined) {
      this.#held.push(bytes);
      this.#line ||= bytes.includes(0x0a);
      this.#deliver();
      if (this.#held.size > MAX_UNREAD) {
        this.#held.clear();
        this.fault = `the guest agent sent more than ${MAX_UNREAD / 1024 / 1024} MiB of the stdout of claude after the Harness told it to stop, so the Turn fails (ADR-0086)`;
      }
    }
    if (this.fault !== undefined) {
      // The rest is not read: the process ends, and the Turn fails with the reason.
      void this.end(0);
    } else if (!this.#paused && this.#held.size >= PAUSE_AT) {
      // Back pressure: a reader that does not take the bytes pauses the process's output, once.
      this.#paused = true;
      this.#spawned.pause();
    }
  }

  /** Gives `stdout` the next piece when it asked for one. A part of a line waits until it is a whole block: the SDK
   * joins the parts of a line, and each costs it some 32 bytes, so a line that comes 1 byte at a time would cost it many
   * times its size (ADR-0088). */
  #deliver(): void {
    if (!this.#wanted || this.stdout.destroyed) return;
    const { size } = this.#held;
    if (size === 0 && this.#ended) {
      this.#wanted = false;
      this.stdout.push(null);
      return;
    }
    if (size === 0 || (size < JOINED_BLOCK && !this.#line && !this.#ended)) return;
    this.#wanted = false;
    const piece = this.#held.take()!;
    if (this.#held.size === 0) this.#line = false;
    if (this.#paused && this.#held.size < PAUSE_AT) {
      this.#paused = false;
      this.#spawned.resume();
    }
    this.stdout.push(piece);
  }

  /** Bytes of the process's stderr: only the end is kept. */
  err(chunk: Buffer): void {
    this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4096);
  }

  /** The process ended, or its stream is lost. */
  get ended(): boolean {
    return this.#ended;
  }

  get killed(): boolean {
    return this.#killed;
  }
  get exitCode(): number | null {
    return this.#exitCode;
  }
  get signalCode(): NodeJS.Signals | null {
    return this.#signalCode;
  }
  kill(signal: NodeJS.Signals): boolean {
    if (this.#ended) return false;
    this.#killed = true;
    this.#spawned.signal(signal);
    return true;
  }

  /**
   * End the process: SIGTERM, then SIGKILL after `graceMs`. Resolves when it has exited, or when its
   * exit did not come within `EXIT_AFTER_KILL_MS` after SIGKILL: then its stream is lost, and the
   * Harness reads it no more (TH-1: a process outside the group can hold the pipe, and a guest agent
   * that does not answer sends no exit).
   */
  async end(graceMs = END_GRACE_MS): Promise<void> {
    if (this.#ended) return;
    this.kill("SIGTERM");
    if ((await within(this.exited, graceMs)) !== "late") return;
    this.kill("SIGKILL");
    if ((await within(this.exited, EXIT_AFTER_KILL_MS)) === "late") this.#finish({ code: null, signal: "SIGKILL" });
  }
}

/** `promise`'s value, or "late" after `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ms)));
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The SDK's `spawnClaudeCodeProcess` over the guest agent: each process that the SDK starts is
 * `claude` in the Sandbox, with the argv, the cwd and the env that the SDK gives. The env is the one
 * that the Turn gave the SDK (`claude-turn.ts`) and the SDK's own few variables: never this process's
 * env, which holds Stand-ins of keys that the Sandbox must not hold. `made` hears each process.
 */
export function claudeSpawner(
  children: ChildPolicy,
  made: (proc: GuestClaudeProcess) => void,
  graceMs: number = END_GRACE_MS,
): (options: SpawnOptions) => SpawnedProcess {
  return (options) => {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.env)) if (typeof value === "string") env[name] = value;
    let proc: GuestClaudeProcess | undefined;
    const spawned = children.spawner.spawn(
      {
        argv: [options.command, ...options.args],
        env,
        cwd: options.cwd ?? env.HOME ?? "/",
        stdin: true,
        tied: true,
        guestHarness: true,
      },
      { onStdout: (chunk) => proc?.out(chunk), onStderr: (chunk) => proc?.err(chunk) },
    );
    proc = new GuestClaudeProcess(spawned);
    // The SDK's own signal fires after its graceful close (stdin EOF and its grace): end the process.
    options.signal.addEventListener("abort", () => void proc.end(graceMs), { once: true });
    made(proc);
    return proc;
  };
}
