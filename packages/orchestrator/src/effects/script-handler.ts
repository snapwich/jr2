// What does the work of a Script (ADR-0090): the handler that the runner of a function (function-run.ts) asks for each
// program and each file call of `$`.
//
// THE POD SENDS A REQUEST AND NOTHING THAT IS TRUE. The Orchestrator builds each call here from its own facts of the run:
// the Harness or the Effector of the Workspace, the Worktree, the commit and the ids. From the pod it takes what a Harness
// or an Effector takes from anybody: an argv, an env, a stdin, a path, a timeout and a bound of the output.
//
// THE PLACE. With no `pin`, a call is one call of the exec of the Sandbox's Harness. With `pin: true` it is one call of the
// Workspace's Effector, in a Command pod with no secret, on a clean clone of the commit (ADR-0068). The id of the calls is
// the id of the run of the function, and the number of a call is the number of the request.
//
// A PROGRAM STARTS AT MOST ONE TIME. A Harness that started again knows no call, so a start that can have reached it is
// never sent again: the row of the ledger has the number of a program before its start leaves, and after a restart of the
// Orchestrator a number on the row is followed and not started. When nobody knows how a program ended the answer is
// `unknown`, and the run of the function is lost. An Effector that started again holds no Script, so it starts nothing for
// a call of one: there a start is sent again.

import { orchestratorLine, errorOf } from "../lib/log.ts";
import { harnessWireOf } from "../turns/harness-transport.ts";
import { createExecPort } from "../turns/harness-client.ts";
import { ExecDefect, ExecRefused, type ExecPort, type ExecPortFactory } from "../turns/exec-port.ts";
import { MAX_EXEC_HEAD_BYTES, type ExecCall } from "@jr2/agent-protocol/wire";
import type { AmbientHandles } from "../turns/ambient.ts";
import { commandStarted, commandVerdict, followCommandWait } from "./command-pods.ts";
import type { Waits } from "./effect-waits.ts";
import {
  needsASlot,
  SCRIPT_PROGRAMS_KEPT,
  type EffectMarker,
  type ScriptProgram,
  type ScriptPrograms,
} from "./effect.ts";
import {
  EffectorForged,
  EffectorMalformed,
  EffectorRefused,
  MAX_PROGRAM_OUTPUT_BYTES,
  MAX_SCRIPT_CALLS,
  MAX_SCRIPT_HEAD_BYTES,
  ScriptCallShape,
  ScriptCallStateShape,
  type ScriptAnswer,
  type ScriptCall,
} from "./effector-wire.ts";
import { followStream, type StreamFollower } from "./effector-stream.ts";
import { followCall, keptWithin, startOnce } from "./exec-drive.ts";
import { FunctionDefect, type FunctionAnswer, type FunctionHandler, type FunctionRequest } from "./function-run.ts";
import type { FunctionSeat, HandlerOf } from "./function-start.ts";
import { cutTargetOf, effectorTargetOf, repoRefOf } from "./sandbox-effect.ts";
import { EffectorBusy, scriptsClientOf, type ScriptsPort, type ScriptsPortFactory } from "./scripts-client.ts";
import type { ScriptParts } from "./script-effect.ts";
import { envFault } from "./script-env.ts";

/** The clients of the two places. A test gives its own. */
export type ScriptPorts = { readonly exec?: ExecPortFactory; readonly scripts?: ScriptsPortFactory };

type Seat = FunctionSeat<ScriptParts>;

/** The times of the handler. A seam for the tests. */
export const SCRIPT_TIMING = {
  /** How long `end` tries to reach the Harness or the Effector before it gives up. */
  endWithinMs: 30_000,
  /** The first wait before a request is sent again. It doubles, up to `againMostMs`. */
  againMs: 250,
  againMostMs: 10_000,
};

/** How many times a file call is sent when the Harness does not know it. */
const FILE_CALL_TRIES = 3;
/** The answers that stay at the place, for a connection that ended before the pod had them. An older one is forgotten. */
const ANSWERS_KEPT = 32;
const ANSWER_BYTES_KEPT = 16 << 20;
/** The most characters of a command line on the feed, and of the name of a program on the row. */
const MAX_LINE = 200;
/** The most characters of a command line on the row: a run keeps those of 20 Scripts, 20 for each, and each save writes them. */
const MAX_KEPT_LINE = 1000;
const MAX_NAME = 100;
/** The most characters of the word of a Harness or of an Effector why it cannot tell how a call ended. */
const MAX_REASON = 1000;

/** How a call ended, before its answer is checked. */
type CallEnd = { readonly state: unknown; readonly bytes: Uint8Array } | { readonly unknown: string };

/** One call for a place. */
type PlaceCall = {
  /** The id of the run of the function, and the number of the request. */
  readonly id: string;
  readonly n: number;
  readonly call: ScriptCall;
  readonly bytes: Uint8Array;
  /** The row of the ledger had this program before this request, so its start can have left. */
  readonly sent: boolean;
  readonly signal: AbortSignal;
  /** It waits before it runs, and why. */
  readonly waits: Waits;
  /** Put what the program wrote on the feed. */
  readonly wrote: (output: Pick<EffectMarker, "stage" | "text" | "dropped">) => void;
  /** Forget each answer that stays, so that the place has room. */
  readonly makeRoom: () => Promise<void>;
};

/** Where the calls of a Script run. */
type Place = {
  /** The head of the request that goes to the place for a call, and the most bytes that the place takes of one. */
  headOf(call: ScriptCall): ExecCall;
  readonly mostHead: number;
  call(call: PlaceCall): Promise<CallEnd>;
  forget(id: string, n: number): Promise<void>;
  /** End each program of one run of the function, and forget each call. It rejects when it could not. */
  end(id: string): Promise<void>;
};

/** What the handler keeps on the row of the ledger. */
type Kept = {
  /** The run of the function that the rest is of. */
  readonly function: string;
  /** The highest number of a program whose start can have left. */
  readonly sent: number;
  /** Of a pinned Script: its open can have reached the Effector. */
  readonly opened?: true;
  /** The programs of that run whose end jr2 has not told, by their numbers. */
  readonly open: Readonly<Record<string, OpenProgram>>;
};

/** What the tap tells of a program at its end (ADR-0087): when it started, and its place among the programs of the Script. */
type OpenProgram = { readonly at: number; readonly nth: number };

/** The handler of a Script. `ports`: the clients of a test. */
export function scriptHandler(ports: ScriptPorts = {}): HandlerOf<ScriptParts> {
  return (seat) => {
    let kept = keptOf(seat.kept);
    const keep = (more: Partial<Kept> & { function: string }, programs?: ScriptPrograms): void => {
      const before = kept?.function === more.function ? kept : { sent: 0, open: {} };
      kept = { ...before, ...more };
      seat.keep(kept, programs);
    };
    const opened = {
      has: (id: string): boolean => kept?.function === id && kept.opened === true,
      add: (id: string): void => keep({ function: id, opened: true }),
    };
    const made = seat.parts.pin
      ? commandPodOf(seat, ports.scripts ?? scriptsClientOf, opened)
      : sandboxOf(seat, ports.exec ?? realExecPort);
    if ("invalid" in made) return made;
    return handlerAt(seat, made, {
      sent: (id) => (kept?.function === id ? kept.sent : 0),
      send: (id, n, programs) => {
        const open = { ...(kept?.function === id ? kept.open : {}), [n]: { at: Date.now(), nth: seat.part() } };
        keep({ function: id, sent: n, open }, programs);
      },
      open: (id) => (kept?.function === id ? Object.keys(kept.open).map(Number) : []),
      ended: (id, n, how, programs) => {
        if (kept?.function !== id) return;
        const { [n]: program, ...open } = kept.open;
        // The pod can ask again for a program whose end it lost. That end is told one time.
        if (program === undefined) return;
        const { at: startedAt, nth } = program;
        const { outcome, code } = how;
        const of = { effectId: seat.id, function: id, program: n, nth, ...(code !== undefined ? { code } : {}) };
        seat.binding.tap?.({ type: "program-ended", at: Date.now(), startedAt, ...of, labels: { outcome } });
        keep({ function: id, open }, programs);
      },
      reached: (id) => kept?.function === id,
    });
  };
}

const realExecPort: ExecPortFactory = (endpoint, pinned) =>
  createExecPort({ baseUrl: endpoint, ...harnessWireOf(pinned) });

function keptOf(kept: Seat["kept"]): Kept | undefined {
  if (typeof kept?.function !== "string" || typeof kept.sent !== "number") return undefined;
  const open = (kept.open ?? {}) as Kept["open"];
  return { function: kept.function, sent: kept.sent, open, ...(kept.opened === true ? { opened: true } : {}) };
}

/** What the row of the ledger says of the programs of a run of the function. */
type Ledger = {
  /** The highest number of a program whose start can have left. */
  readonly sent: (id: string) => number;
  readonly send: (id: string, n: number, programs: ScriptPrograms) => void;
  readonly reached: (id: string) => boolean;
  /** The numbers of the programs that have no end yet. */
  readonly open: (id: string) => number[];
  /** A program ended: tell the tap, and write the row with `programs`. */
  readonly ended: (id: string, n: number, how: ProgramEnd, programs?: ScriptPrograms) => void;
};

/** How a program ended. `aborted`: jr2 ended it with its Script. */
type ProgramEnd = { readonly outcome: NonNullable<ScriptProgram["outcome"]> | "aborted"; readonly code?: number };

function handlerAt(seat: Seat, place: Place, ledger: Ledger): FunctionHandler {
  const { parts } = seat;
  /** The runs of the function that asked for something in this process. */
  const asked = new Set<string>();
  const programs = programsOf(seat);
  /** The answers that stay at the place. */
  let answers: { id: string; n: number; bytes: number }[] = [];

  const forget = async (old: typeof answers): Promise<void> => {
    await Promise.all(old.map(({ id, n }) => place.forget(id, n).catch(() => {})));
  };
  const answered = (id: string, n: number, bytes: number): void => {
    answers.push({ id, n, bytes });
    let held = answers.reduce((sum, a) => sum + a.bytes, 0);
    let from = 0;
    while (answers.length - from > ANSWERS_KEPT || (held > ANSWER_BYTES_KEPT && from < answers.length - 1)) {
      held -= answers[from++]!.bytes;
    }
    if (from > 0) void forget(answers.splice(0, from));
  };

  return {
    async ask(request): Promise<FunctionAnswer> {
      const { function: id, request: n, body, signal, waits } = request;
      const read = callOf(request, parts.timeoutMs);
      if ("refused" in read) return read;
      const { call } = read;
      // The pod filled at most the head of a frame, and jr2 adds to it. A place refuses a longer head, and that refusal is
      // a defect of jr2, so the function hears it here.
      const head = Buffer.byteLength(JSON.stringify(place.headOf(call)));
      if (head > place.mostHead) {
        return {
          refused:
            `the call has ${head} bytes, and its bound is ${place.mostHead}: give a long text to a program on its ` +
            "`stdin`, or write a file with $.write",
        };
      }
      asked.add(id);
      const program = call.call === "program";
      const sent = program && n <= ledger.sent(id);
      // Before the first wait: the runner asks in the order of the numbers, and the row is on the disk before a start leaves.
      if (program && !sent) {
        ledger.send(id, n, programs.start(request.run, n, call.argv));
        seat.mark({ stage: "output", text: `$ ${lineOf(call.argv, MAX_LINE)}\n`, program: n });
      }
      const wrote: PlaceCall["wrote"] = (output) => seat.mark({ ...output, program: n });
      const makeRoom = (): Promise<void> => forget(answers.splice(0));
      let end: CallEnd;
      try {
        end = await place.call({ id, n, call, bytes: body, sent, signal, waits, wrote, makeRoom });
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof ExecRefused || err instanceof ExecDefect || err instanceof EffectorRefused) {
          throw new FunctionDefect(`script "${seat.slot}": ${err.message}`, { cause: err });
        }
        if (err instanceof FunctionDefect) throw err;
        end = { unknown: errorOf(err) };
      }
      const answer = answerOf(call, end);
      if (program) {
        const how = howOf(answer);
        ledger.ended(id, n, how, programs.end(n, how));
      }
      if ("unknown" in answer) return { unknown: `${whatOf(call)}: ${answer.unknown}` };
      answered(id, n, answer.body.length);
      return answer;
    },
    async end(id): Promise<void> {
      answers = answers.filter((a) => a.id !== id);
      // An Orchestrator that ended before the row had a word of the run can have left a Command object of a pinned Script.
      if (!parts.pin && !asked.has(id) && !ledger.reached(id)) return;
      asked.delete(id);
      for (const n of ledger.open(id)) ledger.ended(id, n, { outcome: "aborted" });
      try {
        await place.end(id);
      } catch (err) {
        console.error(
          orchestratorLine(
            "script-end-failed",
            ["run", seat.binding.runId],
            ["slot", seat.slot],
            ["effect", seat.id],
            ["function", id],
            ["error", errorOf(err)],
          ),
        );
        throw err;
      }
    },
  };
}

// --- The request and its answer --------------------------------------------------------------------------------------

/** The call that a request asks for, or why jr2 makes none. The wire of the pod has read the shape already, and it is read
 * again here, because this is what the Harness and the Effector get. */
function callOf(
  { ask, body, request }: FunctionRequest,
  mostMs: number,
): { readonly call: ScriptCall } | { readonly refused: string } {
  if (ask.call === "effect")
    return { refused: "a Script makes no call: a call that reads goes into a Query (ADR-0090)" };
  if (ask.call === "program") {
    const fault = envFault(ask.env);
    if (fault !== undefined) return { refused: fault };
  }
  const read = ScriptCallShape.safeParse(ask);
  if (!read.success)
    return { refused: `the call is not one of a Script: ${read.error.issues[0]?.message ?? "its shape"}` };
  if (!Number.isInteger(request) || request < 1 || request > MAX_SCRIPT_CALLS) {
    return { refused: `a Script makes at most ${MAX_SCRIPT_CALLS} calls (ADR-0090)` };
  }
  const call = read.data;
  if (body.length > MAX_PROGRAM_OUTPUT_BYTES)
    return { refused: `the bytes of a call are at most ${MAX_PROGRAM_OUTPUT_BYTES}` };
  const takesBytes = call.call === "write" || (call.call === "program" && call.stdin === true);
  if (!takesBytes && body.length > 0) return { refused: `a ${call.call} call with no stdin takes no bytes` };
  return { call: call.call === "program" ? { ...call, timeoutMs: Math.min(call.timeoutMs, mostMs) } : call };
}

/** The answer for the function. What the Harness says is the word of the Sandbox, so it is checked against the call. */
function answerOf(
  call: ScriptCall,
  end: CallEnd,
): { readonly answer: ScriptAnswer; readonly body: Uint8Array } | { readonly unknown: string } {
  if ("unknown" in end) return end;
  const read = ScriptCallStateShape.safeParse(end.state);
  if (!read.success) return { unknown: "its answer is not the wire's shape" };
  if (read.data.state === "unknown") return { unknown: plain(read.data.reason, MAX_REASON) };
  if (read.data.state === "running") return { unknown: "its answer says that it still runs" };
  const { answer } = read.data;
  const { bytes } = end;
  const fits = answer.call === call.call || (answer.call === "failed" && call.call !== "program");
  if (!fits || bytes.length !== lengthOf(answer) || !withinBound(call, answer)) {
    return { unknown: "its answer is not one of this call" };
  }
  return { answer, body: bytes };
}

function lengthOf(answer: ScriptAnswer): number {
  if (answer.call === "program" && answer.outcome !== "not-started") return answer.stdout + answer.stderr;
  return answer.call === "read" ? answer.size : 0;
}

/** The most bytes of the answer of a call, after its head. */
const outputOf = (call: ScriptCall): number =>
  call.call === "program" ? 2 * call.maxOutput : call.call === "read" ? call.maxOutput : 0;

function withinBound(call: ScriptCall, answer: ScriptAnswer): boolean {
  if (call.call === "program" && answer.call === "program" && answer.outcome !== "not-started") {
    return answer.stdout <= call.maxOutput && answer.stderr <= call.maxOutput;
  }
  return !(call.call === "read" && answer.call === "read") || answer.size <= call.maxOutput;
}

const whatOf = (call: ScriptCall): string =>
  call.call === "program"
    ? `the program ${lineOf(call.argv, MAX_NAME)}`
    : `the ${call.call} of ${plain(call.path, MAX_NAME)}`;

/** Text on one line, with no control character, and bounded. */
function plain(text: string, most: number): string {
  const flat = text.slice(0, most + 1).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
  return flat.length > most ? `${flat.slice(0, most)}…` : flat;
}

function lineOf(argv: readonly string[], most: number): string {
  // An argv can have a great many entries: no more than the line can show are read.
  return plain(
    argv
      .slice(0, most)
      .map((a) => a.slice(0, most + 1))
      .join(" "),
    most,
  );
}

/** The command line for a reader: an argument that a shell would split or change is in single quotes, so each one is clear.
 * It is no line to run again: it has no control character, and a long one is cut. */
function shellLineOf(argv: readonly string[]): string {
  const quoted = (arg: string): string => (/^[\w@%+=:,./^~-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
  return lineOf(
    argv.slice(0, MAX_KEPT_LINE).map((arg) => quoted(arg.slice(0, MAX_KEPT_LINE + 1))),
    MAX_KEPT_LINE,
  );
}

/** The programs of the Script for the status of the run. */
function programsOf(seat: Seat) {
  let now: ScriptPrograms | undefined;
  return {
    start(run: number, n: number, argv: readonly string[]): ScriptPrograms {
      // After a restart of the Orchestrator the row has the programs before it.
      const row = seat.binding.effectRow?.(seat.id);
      now ??= row !== undefined && "programs" in row ? row.programs : undefined;
      const before = now?.run === run ? now : { started: 0, list: [] };
      const list = [...before.list, { n, program: plain(argv[0]!, MAX_NAME), line: shellLineOf(argv) }].slice(
        -SCRIPT_PROGRAMS_KEPT,
      );
      now = { run, started: before.started + 1, list };
      return now;
    },
    /** The programs with the end of one of them. Undefined: that one is not in the list. */
    end(n: number, how: ReturnType<typeof howOf>): ScriptPrograms | undefined {
      const row = seat.binding.effectRow?.(seat.id);
      now ??= row !== undefined && "programs" in row ? row.programs : undefined;
      if (now === undefined || !now.list.some((p) => p.n === n && p.outcome === undefined)) return undefined;
      now = { ...now, list: now.list.map((p) => (p.n === n ? { ...p, ...how } : p)) };
      return now;
    },
  };
}

function howOf(end: ReturnType<typeof answerOf>): ProgramEnd & Pick<ScriptProgram, "outcome" | "signal"> {
  if ("unknown" in end || end.answer.call !== "program") return { outcome: "unknown" };
  const { answer } = end;
  if (answer.outcome === "exited") return { outcome: "exited", code: answer.code };
  if (answer.outcome === "killed") return { outcome: "killed", signal: plain(answer.signal, 20) };
  return { outcome: answer.outcome };
}

// --- The Sandbox ------------------------------------------------------------------------------------------------------

/** The Harness of the Sandbox, for a Script with no `pin`. */
function sandboxOf(seat: Seat, portOf: ExecPortFactory): Place {
  const { binding, parts } = seat;
  const { endpoint, sandbox } = seat.ambient!;
  const port: ExecPort = portOf(endpoint, binding.harnessPinned?.(sandbox));
  const at = seat.worktree !== undefined ? { worktree: seat.worktree } : {};
  const headOf = (call: ScriptCall): ExecCall => ({ ...call, ...at });

  /** Follow a call that the Harness can know. Undefined: it does not know it. */
  const follow = async (c: PlaceCall, from: number | undefined): Promise<CallEnd | "never-known"> => {
    const end = await followCall(port, c.id, c.n, from, outputOf(c.call), c.signal, c.wrote);
    if (c.signal.aborted) throw c.signal.reason;
    if (end === "lost") return { unknown: "the Harness lost it while it ran (it started again)" };
    return end === "never-known" ? end : { state: end.head, bytes: end.bytes };
  };

  const program = async (c: PlaceCall, exec: ExecCall): Promise<CallEnd> => {
    if (c.sent) {
      const end = await follow(c, undefined);
      if (end !== "never-known") return end;
      return { unknown: "its start can have reached the Harness, which does not know it; jr2 does not start it again" };
    }
    const send = (): Promise<void> => port.startCall(c.id, c.n, exec, c.bytes, c.signal);
    const start = await startOnce(send, c.signal, { busy: true, waits: c.waits });
    const end = await follow(c, 0);
    if (end !== "never-known") return end;
    // The start can still be on its way: the mark of a delete keeps it from starting there.
    if (start === "uncertain") void keptWithin(() => port.forgetCall(c.id, c.n), parts.timeoutMs).catch(() => {});
    return {
      unknown:
        start === "uncertain"
          ? "its start can have reached the Harness, which does not know it; jr2 does not start it again"
          : "the Harness lost it after it started (it started again)",
    };
  };

  /** A file call that is sent again does what the first one did: the function waits for it. */
  const file = async (c: PlaceCall, exec: ExecCall): Promise<CallEnd> => {
    for (let tries = 0; tries < FILE_CALL_TRIES; tries++) {
      const send = (): Promise<void> => port.startCall(c.id, c.n, exec, c.bytes, c.signal);
      await startOnce(send, c.signal, { busy: true, waits: c.waits });
      const end = await follow(c, 0);
      if (end !== "never-known") return end;
    }
    return { unknown: "the Harness does not know it" };
  };

  return {
    headOf,
    mostHead: MAX_EXEC_HEAD_BYTES,
    call: (c) => {
      const exec = headOf(c.call);
      return c.call.call === "program" ? program(c, exec) : file(c, exec);
    },
    forget: (id, n) => port.forgetCall(id, n),
    end: async (id) => {
      const send = (): Promise<void> => port.endCalls(id);
      if (await keptWithin(send, SCRIPT_TIMING.endWithinMs)) return;
      // The programs end with their own timeout. A Harness that comes back before that ends them now.
      void keptWithin(send, parts.timeoutMs).catch(() => {});
      throw new Error("the Harness did not take the end of the programs");
    },
  };
}

// --- The Command pod of a pinned Script -------------------------------------------------------------------------------

/** The Repo Slot that the `worktree` of a pinned Script says. The Effector takes the commit by its id from the Repo cache,
 * or from the clone of the slot, and reads no branch and no file of the Worktree. So the default Worktree does too, which no
 * cut makes. Each other name needs its cut: with none, nothing says that the Worktree is there. */
function repoSlotOf(
  worktree: string,
  ambient: AmbientHandles,
  binding: Seat["binding"],
): { readonly repo: string } | { readonly fault: string } {
  const repo = Object.keys(ambient.repos).find((slot) => worktree === `/work/${slot}/default`);
  if (repo !== undefined) return { repo };
  const cut = cutTargetOf(worktree, { ambient, binding }, {});
  return "fault" in cut ? cut : { repo: cut.target.repo };
}

/** The Effector of the Workspace, for a Script with `pin: true`. */
function commandPodOf(
  seat: Seat,
  portOf: ScriptsPortFactory,
  opened: { has(id: string): boolean; add(id: string): void },
): Place | { readonly invalid: string } {
  const { binding, parts, slot, id: effect } = seat;
  const ambient = seat.ambient!;
  const what = `script "${slot}"`;
  if (seat.worktree === undefined) throw new Error(`${what}: ${needsASlot("script", { pin: true })} (ADR-0090)`);
  if (binding.commandPods === undefined) {
    throw new Error(`${what} (pin) runs in a Command pod, and this Orchestrator writes no Command object (ADR-0068)`);
  }
  const pods = binding.commandPods;
  // A word that an Agent or a Chart can say, as for a `command` in a Command pod.
  const named = repoSlotOf(seat.worktree, ambient, binding);
  if ("fault" in named) return { invalid: named.fault };
  const { url, ...repo } = repoRefOf(ambient, named.repo, seat.worktree);
  const pin = (seat.input as { sha: string }).sha;

  /** The Effector, once its address is known. One client serves each run of the function. */
  let port: Promise<ScriptsPort> | undefined;
  const portFor = (signal: AbortSignal): Promise<ScriptsPort> => {
    port ??= effectorTargetOf(binding, ambient.sandbox, what, signal).then(
      (target) => {
        if (target === undefined) throw signal.reason;
        try {
          return portOf(target);
        } catch (err) {
          throw new FunctionDefect(`${what}: ${errorOf(err)}`, { cause: err });
        }
      },
      (err: unknown) => {
        throw new FunctionDefect(errorOf(err), { cause: err });
      },
    );
    port.catch(() => (port = undefined));
    return port;
  };
  const release = async (): Promise<boolean> => {
    try {
      await pods.release(effect);
      return true;
    } catch (err) {
      console.warn(
        orchestratorLine("command-delete-failed", ["run", binding.runId], ["effect", effect], ["error", errorOf(err)]),
      );
      return false;
    }
  };

  // The clone is the default of the Effector too. It is said each time, so that no default decides.
  const headOf = (call: ScriptCall): ScriptCall => (call.call === "program" ? { ...call, cwd: call.cwd ?? "." } : call);

  /** The open of each run of the function. */
  const opens = new Map<string, Promise<{ readonly port: ScriptsPort } | { readonly unknown: string }>>();
  const openFor = (id: string, signal: AbortSignal, waits: Waits) => {
    let open = opens.get(id);
    if (open === undefined) {
      open = openPod(id, signal, waits);
      opens.set(id, open);
      open.catch(() => {});
    }
    return open;
  };

  async function openPod(
    id: string,
    signal: AbortSignal,
    waits: Waits,
  ): Promise<{ readonly port: ScriptsPort } | { readonly unknown: string }> {
    const to = await portFor(signal);
    let name: string | undefined;
    let ask = (): ReturnType<ScriptsPort["open"]> => to.poll(id, signal);
    if (!opened.has(id)) {
      // An Orchestrator that ended before it kept that this run opened left an object that nothing names.
      await release();
      let made: Awaited<ReturnType<typeof pods.create>>;
      try {
        // The route of the Machine and the slot name the facts of the pod in the converged ConfigMap.
        const route = binding.placementRoute!(seat.self._parent);
        made = await pods.create({ workspace: ambient.sandbox, route, slot, run: binding.runId, effect });
      } catch (err) {
        if (signal.aborted) void release();
        return { unknown: `the Command object could not be written: ${errorOf(err)}` };
      }
      if (signal.aborted) {
        // The release of `end` came before the object was there.
        void release();
        throw signal.reason;
      }
      name = made.name;
      opened.add(id);
      const req = { repo, url, pin, value: made.value, timeoutMs: parts.timeoutMs };
      ask = () => to.open(id, req, signal);
    }
    const viewOf = () => (name !== undefined ? pods.view(name) : pods.ofEffect(effect));
    const told = followCommandWait(viewOf, waits);
    try {
      return await opening();
    } finally {
      told();
    }

    async function opening(): ReturnType<typeof openPod> {
      const from = Date.now();
      let seen = false;
      let sawStart = false;
      for (let wait = SCRIPT_TIMING.againMs; ; ) {
        try {
          const state = await ask();
          if (state.state === "ready") return { port: to };
          if (state.state !== "opening") return { unknown: `the Command pod: ${state.reason ?? state.state}` };
          ask = () => to.poll(id, signal);
          wait = SCRIPT_TIMING.againMs;
        } catch (err) {
          if (signal.aborted || err instanceof EffectorRefused) throw err;
          if (err instanceof EffectorForged || err instanceof EffectorMalformed) return { unknown: err.message };
          // The same open can go out again: the Effector opens one id one time.
          await pause(wait, signal);
          wait = Math.min(wait * 2, SCRIPT_TIMING.againMostMs);
        }
        const view = viewOf();
        seen ||= view !== undefined;
        sawStart ||= commandStarted(view);
        const verdict = commandVerdict(view, {
          now: Date.now(),
          since: name === undefined ? (view?.created ?? from) : from,
          timeoutMs: parts.timeoutMs,
          synced: pods.synced,
          seen,
          sawStart,
        });
        if (verdict !== undefined) return { unknown: verdict.reason };
      }
    }
  }

  return {
    headOf,
    mostHead: MAX_SCRIPT_HEAD_BYTES,
    async call(c): Promise<CallEnd> {
      const open = await openFor(c.id, c.signal, c.waits);
      if ("unknown" in open) return open;
      const { port: to } = open;
      const call = headOf(c.call);
      // The Effector starts nothing for a number that it holds or that was deleted, so a start whose answer was lost goes
      // out again, also after a restart of the Orchestrator.
      let ask = (): ReturnType<ScriptsPort["startCall"]> => to.startCall(c.id, c.n, call, c.bytes, c.signal);
      let stream: StreamFollower | undefined;
      const follow = (): StreamFollower =>
        followStream((offset, signal) => to.stream(c.id, c.n, offset, signal), c.wrote, c.signal, [
          ["run", binding.runId],
          ["effect", effect],
        ]);
      try {
        for (let wait = SCRIPT_TIMING.againMs; ; ) {
          try {
            const { state, bytes } = await ask();
            c.waits(undefined);
            if (call.call === "program") stream ??= follow();
            if (state.state !== "running") {
              await stream?.rest();
              return { state, bytes };
            }
            ask = () => to.readCall(c.id, c.n, c.signal);
            wait = SCRIPT_TIMING.againMs;
          } catch (err) {
            if (c.signal.aborted || err instanceof EffectorRefused) throw err;
            if (err instanceof EffectorForged || err instanceof EffectorMalformed) return { unknown: err.message };
            c.waits(err instanceof EffectorBusy ? err.message : undefined);
            if (err instanceof EffectorBusy) await c.makeRoom();
            await pause(wait, c.signal);
            wait = Math.min(wait * 2, SCRIPT_TIMING.againMostMs);
          }
        }
      } finally {
        stream?.stop();
      }
    },
    forget: async (id, n) => {
      const signal = AbortSignal.timeout(SCRIPT_TIMING.endWithinMs);
      await (await portFor(signal)).forgetCall(id, n, signal);
    },
    async end(id): Promise<void> {
      const signal = AbortSignal.timeout(SCRIPT_TIMING.endWithinMs);
      const ended = opened.has(id)
        ? await portFor(signal)
            .then((to) => endedWithin(to, id, signal))
            .catch(() => false)
        : true;
      opens.delete(id);
      // The operator deletes the pod with its object, and each program of the Script is in that pod.
      const released = await release();
      if (!ended && !released)
        throw new Error("neither the Effector took the end of the Script, nor did its Command object go");
    },
  };
}

/** Send the end of a Script until the Effector takes it, or until `signal` aborts. */
async function endedWithin(port: ScriptsPort, id: string, signal: AbortSignal): Promise<boolean> {
  for (let wait = SCRIPT_TIMING.againMs; !signal.aborted; wait = Math.min(wait * 2, SCRIPT_TIMING.againMostMs)) {
    try {
      await port.end(id, signal);
      return true;
    } catch (err) {
      if (err instanceof EffectorRefused || err instanceof EffectorForged) return false;
      await pause(wait, signal).catch(() => {});
    }
  }
  return false;
}

/** Wait about `ms`, or reject when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      ms / 2 + Math.random() * (ms / 2),
    );
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
