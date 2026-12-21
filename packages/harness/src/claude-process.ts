// The `claude` process of a guest harness (ADR-0086): the Agent SDK's `spawnClaudeCodeProcess`, over
// the guest agent (ADR-0076, ADR-0084). The SDK runs in the Harness; `claude` runs in the Sandbox, in
// the Turn's Worktree, and the SDK speaks to it over its stdin and stdout, which the guest agent
// carries. The spawn frame says `guestHarness`, so the guest agent's memory guard spares the process
// itself and kills its descendants as before, unless the process itself holds the memory (ADR-0061). The process is tied to the guest agent's
// connection: a Harness that loses the connection has lost the stream, so the process ends with it.
//
// Also here: the check of `claude --version` at the first Turn of a guest harness in a Sandbox, and
// the end of a process (SIGTERM, then SIGKILL).

import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk/core";
import type { ChildPolicy } from "./children.ts";
import { EXIT_AFTER_KILL_MS, SpawnError, SpawnLostError, type Spawned, type SpawnExit } from "./spawner.ts";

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

/**
 * The longest line of the stdout of `claude` that the Harness reads, as `mcp-stdio.ts` bounds a
 * server's line. The Agent SDK reads the stream by lines, and holds a line until its newline, so a
 * line with no end filled the Harness's heap (H-6); Workspace code can write into the pipe. The
 * largest line of 447,671 lines of Claude Code sessions (2026-12-20), a tool result with an image,
 * was 1.3 MB: 16 MiB is far above a legal line.
 */
export const MAX_CLAUDE_LINE = 16 * 1024 * 1024;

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
  /** Why the Harness ended the process for what it wrote (a line above `MAX_CLAUDE_LINE`). */
  fault: string | undefined;
  /** The bytes of stdout since its last newline. */
  #line = 0;

  constructor(spawned: Spawned) {
    super();
    this.#spawned = spawned;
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
    // Back pressure: a reader that does not take the bytes pauses the process's output.
    this.stdout = new Readable({ read: () => spawned.resume() });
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
    this.stdout.push(null);
    this.emit("exit", exit.code, exit.signal);
    this.#settle(exit);
  }

  /** Bytes of the process's stdout, from the spawner. */
  out(chunk: Buffer): void {
    if (this.#ended || this.fault !== undefined) return;
    const last = chunk.lastIndexOf(0x0a);
    let longest = this.#line + (last < 0 ? chunk.length : chunk.indexOf(0x0a));
    for (let at = chunk.indexOf(0x0a); at >= 0 && at < last; ) {
      const next = chunk.indexOf(0x0a, at + 1);
      longest = Math.max(longest, next - at - 1);
      at = next;
    }
    this.#line = last < 0 ? this.#line + chunk.length : chunk.length - last - 1;
    if (Math.max(longest, this.#line) > MAX_CLAUDE_LINE) {
      // The line is not read: the process ends, and the Turn fails with the reason.
      this.fault = `claude in the Sandbox wrote a line of more than ${MAX_CLAUDE_LINE / (1024 * 1024)} MiB on its stdout, so the Turn fails (ADR-0086)`;
      void this.end(0);
      return;
    }
    if (!this.stdout.push(chunk)) this.#spawned.pause();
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
