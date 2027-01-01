// Test seams for Effects (ADR-0067): a fake Harness exec the test settles by hand, a port over the
// real `ExecCalls` (real processes, no socket), and a stand-in Workspace that registers the ambient
// handles a `command` reads — the same registration `workspace()`'s registrar makes.

import assert from "node:assert/strict";
import { fromCallback, type AnyActorRef } from "xstate";
import type { ExecCalls } from "@jr2/harness/exec-calls";
import type { CommandOutput } from "../src/effects/effect.ts";
import { registerAmbientHandles, type AmbientHandles } from "../src/turns/ambient.ts";
import type { ExecPort, ExecPortFactory } from "../src/turns/exec-port.ts";
import type { ExecAnswer, ExecCall, ExecRead, ExecRequest } from "@jr2/agent-protocol/wire";

type Program = Extract<ExecCall, { call: "program" }>;

/** How a test ends an exec: what a cut wrote in `tail`; what a program wrote in `stdout` and `stderr`,
 * where `tail` is another word for `stdout`. */
type End = { tail?: string; stdout?: string; stderr?: string } & (
  | { outcome: "exited"; code: number }
  | { outcome: "timeout" }
  | { outcome: "killed"; signal: string }
  | { outcome: "not-started"; reason: string }
  | { outcome: "unknown"; reason: string }
);

/** One exec the fake Harness was asked to start: a cut, or the program of a command. */
export type FakeExec = {
  id: string;
  req: { argv: string[] } & Partial<ExecRequest> & Partial<Program>;
  stdin?: string;
  endpoint: string;
  output?: End;
};

/** The routes of a cut alone: a port that serves no command. */
export const noCalls: Pick<ExecPort, "startCall" | "readCall" | "streamCall" | "forgetCall" | "endCalls"> = {
  startCall: async () => assert.fail("a command, where only a cut is served"),
  readCall: async () => undefined,
  streamCall: async () => undefined,
  forgetCall: async () => {},
  endCalls: async () => {},
};

/** The answer of a program that ended so, as the Harness gives it. */
export function answerOf(end: End): { head: unknown; bytes: Uint8Array } {
  if (end.outcome === "unknown") return { head: { state: "unknown", reason: end.reason }, bytes: new Uint8Array() };
  const settled = (answer: ExecAnswer) => ({ state: "settled", answer });
  if (end.outcome === "not-started") {
    return { head: settled({ call: "program", outcome: end.outcome, reason: end.reason }), bytes: new Uint8Array() };
  }
  const { tail, stdout: out = tail ?? "", stderr: err = "", ...how } = end;
  const stdout = Buffer.from(out);
  const stderr = Buffer.from(err);
  const ran = { stdout: stdout.length, stderr: stderr.length, cut: false };
  return { head: settled({ call: "program", ...how, ...ran }), bytes: Buffer.concat([stdout, stderr]) };
}

/** A Harness that answers each cut at once: `ready`, with the path and the branch of its request. */
export const readyCuts: ExecPortFactory = () => {
  const asked = new Map<string, { path: string; branch: string }>();
  return {
    start: async (id, req) => void asked.set(id, JSON.parse(req.argv.at(-1)!)),
    read: async (id) => {
      const { path, branch } = asked.get(id)!;
      const slot = path.split("/")[2];
      const ready = { outcome: "ready", slot, path, branch, head: "a".repeat(40), found: "none" };
      const output = { outcome: "exited" as const, code: 0, tail: JSON.stringify(ready) };
      return { state: "settled", stream: "", next: 0, output };
    },
    kill: async () => {},
    forget: async () => {},
    ...noCalls,
  };
};

/**
 * A fake Harness exec. `starts` is every exec started; `settle` ends the newest (or the named one);
 * `forgetAll` is a Harness restart — every exec unknown after it. A read of a running exec parks
 * until the test settles it or the signal aborts.
 */
export class FakeHarnessExec {
  readonly starts: FakeExec[] = [];
  readonly kills: string[] = [];
  readonly reads: Array<{ id: string; offset: number | undefined }> = [];
  private readonly execs = new Map<string, FakeExec & { stream: string; waiters: Set<() => void> }>();

  factory: ExecPortFactory = (endpoint) => this.port(endpoint);

  port(endpoint: string): ExecPort {
    const start = (id: string, req: FakeExec["req"], stdin?: string): void => {
      if (this.execs.has(id)) return;
      const exec = { id, req, endpoint, stream: "", waiters: new Set<() => void>(), ...(stdin ? { stdin } : {}) };
      this.execs.set(id, exec);
      this.starts.push(exec);
    };
    /** What the exec wrote from `offset`, once there is something new, or its end. */
    const read = async (id: string, offset: number | undefined, signal: AbortSignal) => {
      const exec = this.execs.get(id);
      if (!exec) return undefined;
      const end = exec.stream.length;
      if ((offset ?? end) >= end && exec.output === undefined) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            exec.waiters.delete(wake);
            resolve();
          };
          exec.waiters.add(wake);
          signal.addEventListener("abort", wake, { once: true });
        });
      }
      if (signal.aborted) throw new Error("aborted");
      const from = Math.min(offset ?? end, exec.stream.length);
      return { exec, stream: exec.stream.slice(from), next: exec.stream.length };
    };
    const kill = (id: string): void => {
      this.kills.push(id);
      this.settle({ outcome: "killed", signal: "SIGKILL", tail: "" }, id);
    };
    return {
      start: async (id, req) => start(id, req),
      read: async (id, offset, _tail, signal) => {
        this.reads.push({ id, offset });
        const got = await read(id, offset, signal);
        if (got === undefined) return undefined;
        const { exec, stream, next } = got;
        const output = exec.output as ExecRead["output"];
        return { state: output === undefined ? "running" : "settled", stream, next, ...(output ? { output } : {}) };
      },
      kill: async (id) => kill(id),
      forget: async () => {},
      startCall: async (id, call, req, bytes) => {
        assert.equal(call, 1, "a command has one program");
        assert.ok(req.call === "program");
        start(id, req, Buffer.from(bytes).toString());
      },
      streamCall: async (id, _call, offset, signal) => {
        this.reads.push({ id, offset });
        const got = await read(id, offset, signal);
        return got && { stream: got.stream, next: got.next, ended: got.exec.output !== undefined };
      },
      // A long poll, as that of the Harness.
      readCall: async (id, _call, _most, signal) => {
        await read(id, undefined, signal);
        const exec = this.execs.get(id);
        return exec && (exec.output ? answerOf(exec.output) : { head: { state: "running" }, bytes: new Uint8Array() });
      },
      forgetCall: async () => {},
      // The end of an Effect: a kill of what runs, or of a start still on its way.
      endCalls: async (id) => {
        if (this.execs.get(id)?.output === undefined) kill(id);
      },
    };
  }

  /** Append to an exec's stream (the newest, or the named one). */
  write(text: string, id = this.starts.at(-1)?.id): void {
    const exec = id && this.execs.get(id);
    if (!exec) throw new Error("no exec to write to");
    exec.stream += text;
    for (const wake of [...exec.waiters]) wake();
  }

  /** End an exec (the newest, or the named one). */
  settle(output: End, id = this.starts.at(-1)?.id): void {
    const exec = id && this.execs.get(id);
    if (!exec || exec.output) return;
    exec.output = output;
    for (const wake of [...exec.waiters]) wake();
  }

  /** The Harness restarted: it knows no exec. */
  forgetAll(): void {
    for (const exec of this.execs.values()) for (const wake of [...exec.waiters]) wake();
    this.execs.clear();
  }
}

/** A port over a real `ExecCalls` — real processes, no socket. It serves a command, and no cut. */
export function callsPort(calls: ExecCalls): ExecPort {
  return {
    start: async () => assert.fail("a cut, where only a command is served"),
    read: async () => undefined,
    kill: async () => {},
    forget: async () => {},
    startCall: async (id, n, req, bytes) => void calls.start(id, n, req, bytes),
    streamCall: (id, n, offset) => calls.stream(id, n, { ...(offset !== undefined ? { offset } : {}), waitMs: 1_000 }),
    readCall: async (id, n) => {
      const read = await calls.read(id, n, 1_000);
      return read && { head: read.state, bytes: Buffer.concat(read.bytes) };
    },
    forgetCall: async (id, n) => calls.forget(id, n),
    endCalls: async (id) => calls.forgetAll(id),
  };
}

/** A port whose each command wrote `stdout` and ended with 0 before the first read. */
export const instantly = (stdout: string): ExecPort => ({
  start: async () => assert.fail("a cut, where only a command is served"),
  read: async () => undefined,
  kill: async () => {},
  forget: async () => {},
  startCall: async () => {},
  streamCall: async () => ({ stream: stdout, next: stdout.length, ended: true }),
  readCall: async () => answerOf({ outcome: "exited", code: 0, stdout }),
  forgetCall: async () => {},
  endCalls: async () => {},
});

/** The output of a command that exited, as its Machine gets it. */
export const ran = (code: number, stdout: string, stderr = ""): CommandOutput =>
  code === 0
    ? { outcome: "exited", ok: true, code, stdout, stderr }
    : { outcome: "exited", ok: false, code, stdout, stderr };

/** The handles a stand-in Workspace registers: one Harness, one Sandbox, its Repo Slots. */
export function handles(repos: Record<string, string> = { app: "/work/app" }): AmbientHandles {
  return { endpoint: "http://harness.invalid", sandbox: "ws-1", repos };
}

/**
 * A stand-in for `workspace()`'s registrar: invoked on a Machine's root, it registers `h` for the
 * Machine it runs in, so every actor below finds them by the parent chain (ambient.ts).
 */
export const fakeWorkspace = (h: AmbientHandles = handles()) =>
  fromCallback(({ self }: { self: AnyActorRef }) => registerAmbientHandles(self._parent!, h));
