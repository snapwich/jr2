// The exec (ADR-0067): where a Machine's `command` Effect runs — its Workspace's Sandbox, started
// through the guest agent, as the Agent's `bash` runs, with the same env — the Stand-ins the
// `workspace()` grants, and no credential of its own (`children.ts`, ADR-0084). It is the Agent's
// user and sees the Sandbox Image's tools. Its program and input come from `/work`, so it is
// Workspace code. The cut (`cut.ts`) is an exec too, marked `step: "cut"` by the Orchestrator: it is
// a step of this process (`ExecStep`, ADR-0076), whose git runs in the Sandbox through the guest
// agent.
//
// Five claims, each a test in exec.test.ts:
//
//   1. argv, never shell text. `spawn(argv[0], argv.slice(1))` with no shell: a metacharacter in an
//      argument is that argument's bytes. `sh -c` is the author's explicit choice, in the argv.
//   2. One id runs once IN THIS PROCESS. The Orchestrator names each exec by its Effect's id; a
//      second start of a known id runs nothing. This is the Harness's half of "no second fire" — the
//      ledger is the Orchestrator's, and so is the other half: a restarted Harness knows no id, so
//      the Orchestrator never sends a start again that may have reached one (it reads by id instead).
//   3. The process group ends with the exec. Each exec leads its own group (the spawner's); its timeout,
//      a kill, and its top process's exit each SIGKILL the whole group, so nothing it started
//      outlives the Effect — there is no fire-and-forget form (ADR-0067).
//   4. A bounded tail is the output; the full stream is read by offset. stdout and stderr in arrival
//      order, kept up to a cap the Orchestrator reads behind, and the last `tail` characters ride
//      the output the Machine routes on.
//   5. A kill holds whatever order it arrives in. The Effect's state can exit while its start is
//      still on the wire, so a kill can reach this process first: it then marks the id killed, and
//      the start that arrives after it runs nothing (D1, ADR-0067).
//
// What it does NOT keep: anything across a Harness restart. A restarted Harness knows no exec, and
// the Orchestrator settles one it cannot find `unknown` — it never runs it again.

import { StringDecoder } from "node:string_decoder";
import type { ChildPolicy } from "./children.ts";
import { SpawnLostError, thereIn, type Spawned } from "./spawner.ts";
import type { ExecOutcome, ExecRead, ExecRequest } from "./wire.ts";

/** Characters of stream an exec keeps for a reader behind it: past this the oldest are dropped. */
const DEFAULT_MAX_STREAM = 1 << 20;
/** Settled execs kept for a reader that has not read them yet; past this the oldest go. */
const DEFAULT_KEEP_SETTLED = 64;

type Exec = {
  child?: Spawned;
  /** A step that runs in this process (`ExecStep`): stop it. */
  stop?: () => void;
  /** The stream kept, starting at character `base` of the whole. */
  stream: string;
  base: number;
  tailMax: number;
  tail: string;
  output?: ExecOutcome;
  /** Why the group was killed, if this side killed it. */
  ended?: "timeout" | "killed";
  timer?: ReturnType<typeof setTimeout>;
  waiters: Set<() => void>;
};

/**
 * One of jr2's own steps, which the Harness runs in its own process when the exec names it
 * (`ExecRequest.step`): the cut, with a guest agent (ADR-0075, ADR-0076). It answers the line that
 * the step's program would print: the Orchestrator reads the exec as for the program, exit 0 with
 * the answer as the last line of its tail. `signal` stops it: the exec's timeout, or a kill.
 */
export type ExecStep = (req: ExecRequest, signal: AbortSignal) => Promise<string>;

export type ExecsOptions = {
  /** The steps that this Harness runs itself, by the name that `ExecRequest.step` gives. An exec
   * that names a step that is not here runs its argv, as each exec does. */
  steps?: Partial<Record<NonNullable<ExecRequest["step"]>, ExecStep>>;
  /** How each exec starts: in the domain, with its env (ADR-0076). */
  children: ChildPolicy;
  maxStream?: number;
  keepSettled?: number;
  /** Called once when an exec settles, with any outcome: a kill by its timeout too. The Harness
   * removes the files that were landed for a cut at a Handoff here (ADR-0080), because a cut that
   * its timeout kills does not reach its own cleanup. */
  onSettled?: (id: string) => void;
};

/** Every exec this Harness process runs or has settled, by the Effect id the Orchestrator named. */
export class Execs {
  private readonly execs = new Map<string, Exec>();
  private readonly children: ChildPolicy;
  private readonly maxStream: number;
  private readonly keepSettled: number;
  private readonly onSettled: ((id: string) => void) | undefined;
  private readonly steps: ExecsOptions["steps"];

  constructor(opts: ExecsOptions) {
    this.children = opts.children;
    this.steps = opts.steps;
    this.onSettled = opts.onSettled;
    this.maxStream = opts.maxStream ?? DEFAULT_MAX_STREAM;
    this.keepSettled = opts.keepSettled ?? DEFAULT_KEEP_SETTLED;
  }

  /** Start an exec under `id`, or nothing when `id` is known — running or settled. */
  start(id: string, req: ExecRequest): "started" | "exists" {
    if (this.execs.has(id)) return "exists";
    const exec: Exec = { stream: "", base: 0, tailMax: Math.max(0, req.tail), tail: "", waiters: new Set() };
    this.execs.set(id, exec);
    void this.launch(id, exec, req);
    return "started";
  }

  /** The checks of `req`'s folder, in the domain (ADR-0084: the folder is the Sandbox's, not this
   * process's), then the spawn. A kill that comes during the checks keeps it from running. */
  private async launch(id: string, exec: Exec, req: ExecRequest): Promise<void> {
    // A folder that is not there is a word an Agent or a Chart can say: the form a command that could
    // not start has, with the reason in the tail (ADR-0067). `root`: its `worktree` must be one.
    let missing: string | undefined;
    try {
      if (req.cwd !== undefined) {
        if (!(await thereIn(this.children.spawner, req.cwd))) missing = `no folder ${req.cwd}: cut the Worktree first`;
        else if (req.root && !(await thereIn(this.children.spawner, `${req.cwd}/.git`)))
          missing = `${req.cwd} is a folder, and no Worktree root`;
      }
    } catch (e) {
      // The spawner ended before it answered: nothing ran, as for a start that failed.
      missing = `could not check ${req.cwd}: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (exec.output !== undefined) return;
    if (exec.ended === "killed") {
      this.append(exec, "jr2: killed before it started; nothing ran\n");
      this.settle(id, exec, { outcome: "killed", signal: "SIGKILL", tail: exec.tail });
      return;
    }
    if (missing !== undefined) {
      this.append(exec, `jr2: ${missing}; nothing ran\n`);
      this.settle(id, exec, { outcome: "exited", code: 127, tail: exec.tail });
      return;
    }
    const step = req.step !== undefined ? this.steps?.[req.step] : undefined;
    if (step !== undefined) return this.runStep(id, exec, req, step);
    const out = new StringDecoder("utf8");
    const err = new StringDecoder("utf8");
    // No `cwd`: the root of the Sandbox, a folder that is always there. The Harness's own folder is
    // not the Sandbox's (ADR-0084).
    // The Agent's processes are the kernel's first choice at the memory limit, never the Harness
    // (ADR-0061) — the same mark the `bash` wrapper gives each command. The spawner writes it after
    // the start: a child that forks before that leaves its early children at the default.
    const child = this.children.spawner.spawn(
      { argv: req.argv, env: { ...this.children.env }, cwd: req.cwd ?? "/", oomScoreAdj: 1000 },
      {
        onStdout: (bytes) => this.append(exec, out.write(bytes)),
        onStderr: (bytes) => this.append(exec, err.write(bytes)),
      },
    );
    exec.child = child;
    exec.timer = setTimeout(() => {
      exec.ended ??= "timeout";
      child.signal("SIGKILL");
    }, req.timeoutMs);
    exec.timer.unref?.();
    child.exited.then(
      ({ code, signal }) => {
        // Its top process ended: end the group with it, so nothing it started outlives it.
        child.signal("SIGKILL");
        if (exec.output !== undefined) return;
        clearTimeout(exec.timer);
        if (exec.ended === "timeout") this.settle(id, exec, { outcome: "timeout", tail: exec.tail });
        else if (signal !== null) this.settle(id, exec, { outcome: "killed", signal, tail: exec.tail });
        else if (code !== null) this.settle(id, exec, { outcome: "exited", code, tail: exec.tail });
        else {
          // The guest agent does not know how it ended, which is no success: the code that `bash` gives then (shell.ts).
          this.append(exec, "jr2: the command ended, and the guest agent could not read its exit code\n");
          this.settle(id, exec, { outcome: "exited", code: 128, tail: exec.tail });
        }
      },
      (e: Error & { code?: unknown }) => {
        if (exec.output !== undefined) return;
        clearTimeout(exec.timer);
        // Killed, and its exit did not come in the spawner's bound (`SpawnLostError`): it settles as
        // the kill that this side sent, so the Effect's timeout is kept (TH-1, E-5).
        if (e instanceof SpawnLostError && exec.ended !== undefined) {
          this.append(exec, `jr2: ${e.message}\n`);
          if (exec.ended === "timeout") this.settle(id, exec, { outcome: "timeout", tail: exec.tail });
          else this.settle(id, exec, { outcome: "killed", signal: "SIGKILL", tail: exec.tail });
          return;
        }
        // It did not start (ENOENT, EACCES), or the spawner ended under it: the shell's exit 127,
        // with the reason in the stream.
        this.append(exec, `jr2: could not start ${req.argv[0]}: ${e.message}\n`);
        if (exec.ended === "killed") this.settle(id, exec, { outcome: "killed", signal: "SIGKILL", tail: exec.tail });
        else this.settle(id, exec, { outcome: "exited", code: 127, tail: exec.tail });
      },
    );
  }

  /** Run a step in this process. Its answer is the stream's last line, and the exec exits 0; a step
   * that throws exits 1, with the reason, which the Orchestrator settles `unknown` as for a program
   * that failed. The timeout and a kill stop it and settle at once: what the step runs in the
   * Sandbox is killed, and its seam throws at its next call. */
  private runStep(id: string, exec: Exec, req: ExecRequest, step: ExecStep): void {
    const ctrl = new AbortController();
    const stop = (): void => {
      if (exec.output !== undefined) return;
      ctrl.abort();
      clearTimeout(exec.timer);
      const tail = exec.tail;
      if (exec.ended === "timeout") this.settle(id, exec, { outcome: "timeout", tail });
      else this.settle(id, exec, { outcome: "killed", signal: "SIGKILL", tail });
    };
    exec.stop = stop;
    exec.timer = setTimeout(() => {
      exec.ended ??= "timeout";
      stop();
    }, req.timeoutMs);
    exec.timer.unref?.();
    let run: Promise<string>;
    try {
      run = step(req, ctrl.signal);
    } catch (err) {
      run = Promise.reject(err);
    }
    run.then(
      (line) => {
        if (exec.output !== undefined) return;
        clearTimeout(exec.timer);
        this.append(exec, `${line}\n`);
        this.settle(id, exec, { outcome: "exited", code: 0, tail: exec.tail });
      },
      (err: unknown) => {
        if (exec.output !== undefined) return;
        clearTimeout(exec.timer);
        const why = err instanceof Error ? err.message : String(err);
        this.append(exec, `jr2: the ${req.step} step failed: ${why.slice(0, 1024)}\n`);
        this.settle(id, exec, { outcome: "exited", code: 1, tail: exec.tail });
      },
    );
  }

  /**
   * Read `id`'s stream from `offset` (absent: from the end) and its output once settled. With
   * `waitMs`, a read that has nothing new parks until something arrives, it settles, or the wait
   * ends. Undefined for an unknown id.
   */
  async read(id: string, opts: { offset?: number; waitMs?: number } = {}): Promise<ExecRead | undefined> {
    const exec = this.execs.get(id);
    if (!exec) return undefined;
    const end = exec.base + exec.stream.length;
    const offset = opts.offset ?? end;
    if (offset >= end && exec.output === undefined && (opts.waitMs ?? 0) > 0) {
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          clearTimeout(timer);
          exec.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, opts.waitMs);
        exec.waiters.add(wake);
      });
    }
    const from = Math.max(offset, exec.base);
    const next = exec.base + exec.stream.length;
    return {
      state: exec.output === undefined ? "running" : "settled",
      stream: exec.stream.slice(Math.min(from - exec.base, exec.stream.length)),
      next: Math.max(next, offset),
      ...(from > offset ? { dropped: from - offset } : {}),
      ...(exec.output !== undefined ? { output: exec.output } : {}),
    };
  }

  /**
   * Kill `id`'s process group (the Effect's state exited, ADR-0067). True when this kill ended it,
   * or kept it from running; false when it had already settled. An id this process does not know
   * is killed before its start arrived: it is kept as settled `killed`, so that start runs nothing.
   */
  kill(id: string): boolean {
    const exec = this.execs.get(id);
    if (!exec) {
      const killed: Exec = { stream: "", base: 0, tailMax: 0, tail: "", ended: "killed", waiters: new Set() };
      this.execs.set(id, killed);
      this.append(killed, "jr2: killed before it started; nothing ran\n");
      this.settle(id, killed, { outcome: "killed", signal: "SIGKILL", tail: "" });
      return true;
    }
    if (exec.output !== undefined) return false;
    exec.ended ??= "killed";
    // Still in its checks (`launch`): it settles `killed`, and nothing runs.
    exec.child?.signal("SIGKILL");
    exec.stop?.();
    return true;
  }

  /** Whether this process holds `id`: it started it, or a kill came before its start. */
  knows(id: string): boolean {
    return this.execs.has(id);
  }

  /** Drop a settled exec — its reader has its output. A running one is kept: false. */
  forget(id: string): boolean {
    const exec = this.execs.get(id);
    if (!exec || exec.output === undefined) return false;
    this.execs.delete(id);
    return true;
  }

  private append(exec: Exec, chunk: string): void {
    exec.stream += chunk;
    if (exec.stream.length > this.maxStream) {
      const drop = exec.stream.length - this.maxStream;
      exec.stream = exec.stream.slice(drop);
      exec.base += drop;
    }
    exec.tail = exec.tailMax === 0 ? "" : (exec.tail + chunk).slice(-exec.tailMax);
    this.wake(exec);
  }

  private settle(id: string, exec: Exec, output: ExecOutcome): void {
    exec.output = output;
    exec.child = undefined;
    exec.stop = undefined;
    this.wake(exec);
    try {
      this.onSettled?.(id);
    } catch {
      // Best effort: the settle stands.
    }
    // Keep the newest settled ones for a reader behind; the oldest go first.
    const settled = [...this.execs].filter(([, e]) => e.output !== undefined);
    for (const [id] of settled.slice(0, Math.max(0, settled.length - this.keepSettled))) this.execs.delete(id);
  }

  private wake(exec: Exec): void {
    for (const wake of [...exec.waiters]) wake();
  }
}
