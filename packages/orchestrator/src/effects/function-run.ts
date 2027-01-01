// The runner of a function (ADR-0090): what a Script and a Query share while their function runs in a pod. The two Effects
// call `runFunction`, and each gives its own `FunctionHandler`, which does what the function asks for.
//
// It gets a pod, sends the function's address and input, gives the pod the tree of the Assembly when the pod asks for it,
// passes each request to the handler, and takes one result. Each frame of the pod is hostile: function-wire.ts bounds its
// size, its depth, its order and its rate, and this file bounds what is in flight. After the end it takes nothing more.
//
// THE CLOCK. The timeout covers each run of the function together. It starts at the first `started` of a pod. It stands
// still while jr2 waits for the pod of a next run, and goes on while a connection to a live pod is made again.
//
// A LOSS. A run is lost when its pod ended or is not the pod of its object, when the pod no longer holds the function, or
// when the handler cannot tell how a program ended. The handler ends each program of that run first. Then:
//   - a Query, or an idempotent Script, runs again whole, at most MAX_FUNCTION_RUNS times in all;
//   - a run that never started is made again too: no program of it can have started, because the handler starts each one;
//   - each other Script ends `unknown`.
// A pod that finds no function before `started` is no loss: the workflow file does not load there, or the address leads to
// no function, which no next run mends. The runner rejects. After `started` the same word is a loss.
// A pod that breaks a rule of the wire gets no other run: the outcome is `unknown`.
//
// A RESTART OF THE ORCHESTRATOR. The function goes on in its pod. `report` gives a `place` before the runner acts on it, and
// waits for the promise that the caller gives, so the caller can put it on disk. `resume` gives that place back.

import type { Duplex } from "node:stream";
import type { z } from "zod";
import { errorOf } from "../lib/log.ts";
import { TELL_WAIT_MS, type Waits } from "./effect-waits.ts";
import { FunctionValueFault, openFunction, type FunctionConnection } from "./function-client.ts";
import {
  FunctionPodEnded,
  type FunctionPods,
  type FunctionWait,
  type FunctionWorkspace,
  type ScriptPodFrom,
} from "./function-pods.ts";
import {
  encodeFrame,
  functionFrames,
  functionRates,
  MAX_ASSEMBLY_TREE_BYTES,
  MAX_CALLS_AT_ONCE,
  MAX_FUNCTION_RUNS,
  MAX_HEAD_BYTES,
  MAX_IN_FLIGHT_BYTES,
  MAX_INPUT_BYTES,
  MAX_MESSAGE,
  MAX_TREE_CHUNK_BYTES,
  plainTreeOf,
  type Frame,
  type FromFunction,
  type FunctionAddress,
  type FunctionCall,
  type ToFunction,
} from "./function-wire.ts";
import { parseJson } from "./output-schema.ts";
import { InFlight, type PodBytes } from "./pod-bytes.ts";
import type { QueryBounds } from "./query-bounds.ts";
import { SCRIPT_POD_FULL, type ScriptBounds } from "./script-bounds.ts";
import type { FunctionOutput } from "./script-effect.ts";

// --- The handler ------------------------------------------------------------------------------------------------

/** One request of a function. */
export type FunctionRequest = {
  /** The id of this run of the function: that of the Effect, and for a later run `<id>.<n>`. The numbers of the requests
   * start again at 1 in each run, so the two together name one request for all time. */
  readonly function: string;
  /** Which run it is, from 1. */
  readonly run: number;
  /** The number of the request in this run. */
  readonly request: number;
  /** What it asks for: a program or a file call of a Script, or a named call of a Query. The shape of the wire took it, and
   * nothing in it is true but that the function asks for it. The name of a call can be each text, also `constructor`, so
   * look it up as an own key. */
  readonly ask: FunctionCall;
  /** The stdin of a program, the content of a write, or the input of a call of a Query as JSON (no bytes: no input). Make a
   * plain tree of a JSON body (`plainTreeOf`) before a schema reads it. */
  readonly body: Uint8Array;
  /** The handler can have had this number of this run before: the answer was lost with a connection, or the Orchestrator
   * started again. A handler of a Script then follows the program that it started for the number, and starts no other. */
  readonly again: boolean;
  /** It aborts when nobody waits for the answer any more. It ends the wait of the handler and no program: only `end` ends
   * a program. When the Orchestrator stops, the function and its programs go on, and the reason is that of `detach`. */
  readonly signal: AbortSignal;
  /** The handler says why this request waits before it does its work, and `undefined` when it waits no more. The end of the
   * request ends its wait too. */
  readonly waits: Waits;
};

/** What the handler gives for a request. */
export type FunctionAnswer =
  /** The answer, with its bytes: those of the output of a program, of a file, or of the output of an Effect as JSON. */
  | { readonly answer: Extract<ToFunction, { frame: "answer" }>["answer"]; readonly body?: Uint8Array }
  /** No call was made: `uses` has no such name, or the input schema refused the input. The call throws in the function. */
  | { readonly refused: string }
  /** The handler cannot tell how a program ended. The run is lost, and the function cannot catch that. */
  | { readonly unknown: string };

/** What a handler rejects with for a defect of jr2 or of the config, which no function can cause and no next run mends. The
 * function ends, and `runFunction` rejects with it: the state takes `onError` (ADR-0067). */
export class FunctionDefect extends Error {}

/** What does the work that a function asks for. The runner calls `ask` for more than one request at a time. */
export interface FunctionHandler {
  /** Do what one request asks for. A rejection counts as `unknown`, but for a `FunctionDefect`. */
  ask(request: FunctionRequest): Promise<FunctionAnswer>;
  /** The most bytes of the answer to a call of a Query: the bound of its body. Absent for a Script. */
  bodyBound?(name: string): number;
  /**
   * End each program of one run, and forget each kept answer of it. Nothing else ends a program. The runner calls it at the
   * end of each run, for whatever reason, and waits for it: a next run starts only after it. It does not call it when the
   * Orchestrator stops (`detach`), because the run goes on. After a rejection there is no next run, because a program of the
   * lost run can still go on. The handler bounds its own time.
   */
  end(functionId: string): Promise<void>;
}

// --- The report --------------------------------------------------------------------------------------------------

/** Where a function is: what a restarted Orchestrator needs to go on with it. It is plain data. */
export type FunctionPlace = {
  /** The name of the Function object. */
  readonly object: string;
  /** Which run, from 1. */
  readonly run: number;
  /** The part of the timeout that the runs before this one used. */
  readonly spentMs: number;
  /** When this run started, in milliseconds since the epoch. Absent: jr2 did not hear that it started. */
  readonly startedAt?: number;
  /** This run was lost and the handler ended its programs, and a next run follows. `spentMs` has the time of this run too,
   * and the wait for the next pod does not count, also when the Orchestrator starts again in it. */
  readonly lost?: true;
};

/** What the runner tells while a function runs. */
export type FunctionReport =
  /** It waits for a pod or for a bound, or it runs and one of its requests or answers waits, for this reason. For
   * `jr2 status` and `jr2 gates`. */
  | { readonly event: "waits"; readonly reason: string }
  /** The function runs, and a request or an answer of it waited (`waits`), or it waited in the script pod for its place. It
   * waits for nothing now. */
  | { readonly event: "waited" }
  /** A pod is asked for this run. The runner sends the function after this report. */
  | { readonly event: "pod"; readonly place: FunctionPlace }
  /** A script pod for `jr2_script_pods_taken` (ADR-0087). `ready`: the operator accepted the take of a pod of the pool. A
   * take that it refuses is not told, because the Script then waits for a new pod. `new`: the Script waits for a new one. */
  | { readonly event: "taken"; readonly from: Exclude<ScriptPodFrom, "held"> }
  /** The function runs. The first one starts the clock of the timeout. */
  | { readonly event: "started"; readonly place: FunctionPlace }
  /** A line that the function wrote to the feed of the run. Mark it as the function's. It is one bounded line. */
  | { readonly event: "feed"; readonly text: string }
  /** A run was lost. `place`: a next run follows. */
  | { readonly event: "lost"; readonly run: number; readonly reason: string; readonly place?: FunctionPlace }
  /** For `jr2_function_refusals` (ADR-0087). `message` is for the log. */
  | { readonly event: "refusal"; readonly reason: "value" | "frame" | "request" | "late"; readonly message: string }
  /** The outcome. The pod keeps its result until the runner goes on after this report. */
  | { readonly event: "ended"; readonly output: FunctionOutput<unknown> };

// --- The options --------------------------------------------------------------------------------------------------

type SharedOptions = {
  /** The id of the Effect. */
  readonly id: string;
  /** The id of the run. */
  readonly run: string;
  readonly address: FunctionAddress;
  /** The hash of the Assembly that the run holds. */
  readonly assembly: string;
  /** The input of the function. `undefined`: it has none. The caller ran the input schema. */
  readonly input: unknown;
  /** The `output` schema of the definition. */
  readonly output: z.ZodType;
  readonly timeoutMs: number;
  readonly handler: FunctionHandler;
  /** The state exits: the function and each program of it end. `runFunction` then rejects with the reason of the signal. */
  readonly signal: AbortSignal;
  /** The Orchestrator stops: the function goes on in its pod, and nothing is ended or deleted. `runFunction` then rejects
   * with the reason of the signal. */
  readonly detach?: AbortSignal;
  /** The runner waits for a promise that it gives. A throw or a rejection ends the function, and `runFunction` rejects. */
  readonly report: (report: FunctionReport) => void | Promise<void>;
  /** The last place that `report` gave, after a restart of the Orchestrator. */
  readonly resume?: FunctionPlace;
};
export type ScriptRunOptions = SharedOptions & {
  readonly kind: "script";
  readonly idempotent: boolean;
  readonly pin: boolean;
  readonly workspace: FunctionWorkspace;
  /** `$.cwd`. */
  readonly cwd: string;
};
export type QueryRunOptions = SharedOptions & {
  readonly kind: "query";
  /** The most calls that the handler makes for one run of the Query. A call that it gets again counts again. */
  readonly maxCalls: number;
};
export type FunctionRunOptions = ScriptRunOptions | QueryRunOptions;

/** What the runner uses of the Instance. */
export type FunctionRunnerParts = {
  readonly pods: FunctionPods;
  readonly bounds: QueryBounds;
  /** The bound on the Scripts of one script pod. */
  readonly scripts: ScriptBounds;
  /** The bytes of the answers in each pod, across the functions of the pod. */
  readonly podBytes: PodBytes;
  /** The archive of an Assembly for the pod of a function (assembly/function-tree.ts). */
  readonly tree: (assembly: string) => Promise<Uint8Array>;
  /** The Orchestrator stops. Until then the runner sends the end of a function to a script pod that does not take it. */
  readonly stopping: AbortSignal;
  /** Makes each TCP connection. For a test. */
  readonly connect?: (ip: string, port: number) => Duplex;
  /** For a test. The defaults are below. */
  readonly times?: Partial<typeof TIMES>;
};

const TIMES = {
  /** After a restart of the Orchestrator: the least time to take a kept result, also when the timeout passed meanwhile. */
  keptResult: 30_000,
  /** The first wait before a pod is dialed again. It doubles, up to `dialAgainMost`. */
  dialAgain: 100,
  dialAgainMost: 2_000,
  /** For how long a ready pod that never took the function is dialed again. Then it is lost. */
  dialFor: 30_000,
  /** How many connections a pod can end before the function starts in it. Then it is lost. */
  dialsBeforeStart: 10,
  /** From the value of a pod to `started`: the pod gets the tree and loads the workflow file. */
  startWithin: 120_000,
  /** How long the connection of a pod that ended can still give its last bytes. */
  podEndsWithin: 1_000,
  valueWithin: undefined as number | undefined,
  /** For how long a request or an answer of a function that runs waits before `waits` says so. */
  tellWait: TELL_WAIT_MS,
};

/** A query pod lives longer than its Query by this: it starts, gets the tree, and its result is read (ADR-0001). */
const DEADLINE_MARGIN_SECONDS = 600;

// --- The parts of a run --------------------------------------------------------------------------------------------

/** The clock of the timeout. */
class Clock {
  #spent: number;
  #since: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #total: number;
  readonly #passed: () => void;
  constructor(total: number, spent: number, passed: () => void) {
    this.#total = total;
    this.#spent = Math.max(0, spent);
    this.#passed = passed;
  }
  get spent(): number {
    return this.#spent + (this.#since === undefined ? 0 : performance.now() - this.#since);
  }
  /** `ago`: for how long the function runs already. `least`: the time that it gets in each case. */
  start(ago = 0, least = 0): void {
    if (this.#since !== undefined) return;
    this.#spent += Math.max(0, ago);
    this.#since = performance.now();
    this.#timer = setTimeout(this.#passed, Math.max(least, this.#total - this.#spent));
  }
  stop(): void {
    clearTimeout(this.#timer);
    this.#spent = this.spent;
    this.#since = undefined;
  }
}

/** One request that the handler works on. */
type Asked = {
  /** The connection that wants the answer. */
  conn: FunctionConnection;
  /** The answer, when its connection ended before it was sent. */
  answer?: Uint8Array;
  /** What the answer takes of the bytes in the pod: the bytes of its body, and at least LEAST_ANSWER. */
  inPod: number;
  /** What the answer holds of the bytes in flight: its bound, and then its length when that is more. */
  bytes: number;
  /** The answer waits for a place in the pod. */
  placing?: boolean;
  /** A file call. The bound on the count is that of programs and calls. */
  readonly file: boolean;
};

/** The least that an answer holds of the bytes in flight and of the bytes in its pod, so a pod that reads no answer, or
 * that never says `taken`, cannot collect many small ones. */
const LEAST_ANSWER = 64 << 10;

/** How one run ended. */
type RunEnd =
  | { readonly output: FunctionOutput<unknown> }
  /** `again`: a next run is permitted when the kind of function permits one. `started`: jr2 heard that the function runs. */
  | {
      readonly lost: string;
      readonly started: boolean;
      readonly again: boolean;
      readonly pod: boolean;
      readonly object: string | undefined;
    };

/** The id of a run of a function, from the id of its Effect and the number of the run. */
export const functionIdOf = (effect: string, run: number): string => (run === 1 ? effect : `${effect}.${run}`);

/** Run one function, and give its outcome. It rejects for a defect (the workflow file does not load in the pod, the API
 * server refuses the Function object, or the handler gives a `FunctionDefect`), and when `signal` or `detach` aborts. */
export async function runFunction(parts: FunctionRunnerParts, o: FunctionRunOptions): Promise<FunctionOutput<unknown>> {
  const { pods, bounds } = parts;
  const times = { ...TIMES, ...parts.times };
  const input = inputOf(o);

  // Three things stop the whole: the timeout, the exit of the state, and the stop of the Orchestrator. The first one counts.
  let cause: "timeout" | "exit" | "detach" | undefined;
  const stop = new AbortController();
  const stopFor = (why: NonNullable<typeof cause>, reason?: unknown): void => {
    if (cause !== undefined) return;
    cause = why;
    stop.abort(reason);
  };
  const onExit = (): void => stopFor("exit", o.signal.reason);
  const onDetach = (): void => stopFor("detach", o.detach?.reason);
  const clock = new Clock(o.timeoutMs, o.resume?.spentMs ?? 0, () => stopFor("timeout"));
  const report = async (told: FunctionReport): Promise<void> => {
    await o.report(told);
  };
  const refusal = (reason: Extract<FunctionReport, { event: "refusal" }>["reason"], message: string): Promise<void> =>
    report({ event: "refusal", reason, message });

  /** Wait for a place of the Instance and for the object, and serve one run in its pod. */
  const once = async (run: number, resumed: FunctionPlace | undefined): Promise<RunEnd> => {
    const id = functionIdOf(o.id, run);
    const wait: FunctionWait = {
      signal: stop.signal,
      waits: (reason) => void report({ event: "waits", reason }).catch(() => {}),
    };
    /** It aborts when the run ends or the Orchestrator stops, for each request that the handler works on. */
    const running = new AbortController();
    let object = resumed?.object;
    let started = resumed?.startedAt !== undefined;
    /** The function can be in the pod. */
    let sent = resumed !== undefined;
    /** The operator did not accept the take of a ready pod, so this run takes no other one. */
    let fresh = false;
    /** The operator did not say yet if it accepts the take of a ready pod. */
    let taking = false;
    let conn: FunctionConnection | undefined;
    let free = (): void => {};
    /** The Orchestrator stops, so the handler did not end the programs. */
    let left = false;
    let late: ((bytes: Uint8Array) => void) | undefined;

    /** End the run in the pod and at the handler. It gives why the handler could not end the programs. */
    const finish = async (podLost: boolean): Promise<string | undefined> => {
      running.abort(cause === "detach" ? stop.signal.reason : new Error("the run of the function ended"));
      clock.stop();
      if (cause === "detach") {
        left = true;
        conn?.destroy();
        free();
        return undefined;
      }
      // The pod of the Scripts with no `pin` serves the next ones too.
      const own = o.kind === "query" || o.pin;
      let over: Promise<unknown> | undefined;
      const shared = !own && !podLost ? object : undefined;
      /** With no word of the pod the function can live there, so jr2 sends the end again until the pod takes it or is gone.
       * It rejects when the pod is not the pod of its object, and then the pod goes. */
      const endAgain = (pod: string): Promise<unknown> =>
        endFunction(parts, pod, id, parts.stopping).catch(() =>
          parts.stopping.aborted ? undefined : pods.release(pod),
        );
      if (conn !== undefined) {
        const { left: gone, taken } = conn.end(late ?? (() => {}));
        await gone;
        if (shared !== undefined) over = taken.then((took) => (took ? undefined : endAgain(shared)));
      } else if (sent && shared !== undefined) over = endAgain(shared);
      let fault: string | undefined;
      if (sent) fault = await o.handler.end(id).then(() => undefined, errorOf);
      // The function holds its place until it ended in the pod.
      if (object !== undefined && (own || podLost)) void pods.release(object).then(free, free);
      else if (over !== undefined) void over.then(free, free);
      else free();
      return fault;
    };

    try {
      if (o.kind === "query") free = object === undefined ? await bounds.take(wait) : bounds.hold();
      else if (!o.pin) {
        const { uid } = o.workspace;
        free = object === undefined ? await parts.scripts.take(uid, wait) : parts.scripts.hold(uid);
      }
      let end: RunEnd | undefined;
      while (end === undefined) {
        const from = object === undefined ? await ask() : undefined;
        try {
          end = await serve(object!);
        } catch (err) {
          // The operator did not accept the take of a ready pod: nothing was sent to it, so it is no lost run. The next pod
          // is made for the Workspace.
          const ready: boolean = from !== undefined && from !== "new" && !fresh && !sent;
          if (!(err instanceof FunctionPodEnded && err.refused === "take" && ready) || cause !== undefined) throw err;
          fresh = true;
          void pods.release(object!);
          object = undefined;
        }
      }
      if ("output" in end) await report({ event: "ended", output: end.output });
      const fault = await finish("lost" in end && end.pod);
      // The next process hears of the loss too, and ends the programs before it starts a next run.
      if (left && "lost" in end) throw stop.signal.reason;
      if (fault === undefined || "output" in end) return end;
      return { ...end, lost: `${end.lost}; and jr2 could not end its programs: ${fault}`, again: false };
    } catch (err) {
      const timeout = cause === "timeout";
      const ended = err instanceof FunctionPodEnded;
      let failed: { error: unknown } | undefined;
      if (timeout) {
        await report({ event: "ended", output: { outcome: "timeout" } }).catch(
          (error: unknown) => (failed = { error }),
        );
      }
      const fault = await finish(ended);
      if (failed !== undefined) throw failed.error;
      if (timeout) return { output: { outcome: "timeout" } };
      if (cause !== undefined) throw stop.signal.reason;
      if (!ended) throw err;
      return {
        lost: fault === undefined ? err.message : `${err.message}; and jr2 could not end its programs: ${fault}`,
        started,
        again: err.refused !== "object" && fault === undefined,
        pod: true,
        object,
      };
    }

    /** Ask for the pod of this run, and report it before anything goes to it. */
    async function ask(): Promise<ScriptPodFrom | undefined> {
      const who = { run: o.run, effect: o.id };
      let from: ScriptPodFrom | undefined;
      // An Orchestrator that ended between the write of an object and its report left one that no place names. It can be
      // that of each run, and each object of this Effect is now of a run that ended.
      if (o.kind === "query" || o.pin) await pods.releaseEffect(o.id, stop.signal);
      if (o.kind === "query") {
        const deadlineSeconds = Math.ceil(o.timeoutMs / 1000) + DEADLINE_MARGIN_SECONDS;
        object = await pods.queryPod({ ...who, assembly: o.assembly, deadlineSeconds }, wait);
      } else {
        const { workspace, pin } = o;
        ({ name: object, from } = await pods.scriptPod({ ...who, workspace, pin, fresh }, wait));
      }
      const place = { object, run, spentMs: clock.spent };
      await report({ event: "pod", place });
      taking = from === "ready";
      if (from === "new") await report({ event: "taken", from });
      return from;
    }

    /** Dial the pod until the function ends in it. */
    async function serve(name: string): Promise<RunEnd> {
      const lost = (reason: string, more: { again?: boolean; pod?: boolean } = {}): RunEnd => ({
        lost: reason,
        started,
        again: more.again ?? true,
        pod: more.pod ?? false,
        object: name,
      });
      const asked = new Map<number, Asked>();
      const outputs = new InFlight();
      const inputs = new InFlight();
      /** Each answer that left on this connection and that the function does not have yet: what frees its place in the pod.
       * Absent: no connection is read. */
      let untaken: Map<number, () => void> | undefined;
      const waiting = waitsInside();
      /** The highest number of a request. After a restart of the Orchestrator nobody knows it. */
      let last = started ? undefined : 0;
      /** The calls of a Query that the handler made in this run. */
      let calls = 0;
      /** The rates are those of the run, so a new connection gives the pod no more frames. */
      const rates = functionRates();
      /** What a request did to the run, for the loop below. */
      let broken: RunEnd | FunctionDefect | undefined;
      let interrupted = (): void => {};
      let dials = 0;
      let backoff = times.dialAgain;
      let since: number | undefined;
      // The function can have ended in its time while no Orchestrator was there: the pod then keeps its result.
      if (resumed?.startedAt !== undefined) clock.start(Date.now() - resumed.startedAt, times.keptResult);

      for (;;) {
        stop.signal.throwIfAborted();
        const pod = await pods.ready(name, started ? { ...wait, waits: () => {} } : wait);
        if (taking) {
          taking = false;
          await report({ event: "taken", from: "ready" });
        }
        since ??= performance.now();
        let next: FunctionConnection;
        try {
          next = await openFunction(pod, {
            signal: stop.signal,
            ...(parts.connect ? { connect: parts.connect } : {}),
            ...(times.valueWithin !== undefined ? { valueTimeoutMs: times.valueWithin } : {}),
          });
        } catch (err) {
          stop.signal.throwIfAborted();
          if (err instanceof FunctionValueFault) {
            await refusal("value", err.message);
            return lost(err.message, { pod: true });
          }
          if (!started && performance.now() - since > times.dialFor) {
            return lost(`jr2 could not reach the pod in ${times.dialFor} ms: ${errorOf(err)}`, { pod: true });
          }
          await pause(backoff, stop.signal);
          backoff = Math.min(backoff * 2, times.dialAgainMost);
          continue;
        }
        since = undefined;
        const got = await converse(next);
        if (got !== undefined) return got;
        // The connection ended and the function did not: the status of the pod says if it is there.
        next.destroy();
        conn = undefined;
        if (!started && ++dials >= times.dialsBeforeStart) {
          return lost("the pod ended each connection before the function started", { pod: true });
        }
        await pause(backoff, stop.signal);
        backoff = Math.min(backoff * 2, times.dialAgainMost);
      }

      /** One connection, until the function ends or the connection does (`undefined`). */
      async function converse(at: FunctionConnection): Promise<RunEnd | undefined> {
        conn = at;
        const attach = started;
        const reader = functionFrames(o.kind, { attach, rates, ...(attach && last !== undefined ? { last } : {}) });
        let told = false;
        const tellLate = (message: string): void => {
          if (told) return;
          told = true;
          void refusal("late", message).catch(() => {});
        };
        late = (bytes) => {
          reader.end();
          const { fault } = reader.push(bytes);
          if (fault?.reason === "late") tellLate(fault.message);
        };
        const lastBefore = last;
        /** Something other than the pod ends this connection: nothing below waits for the pod any more. */
        const interrupt = new AbortController();
        const wake = (): void => {
          interrupt.abort();
          at.wake();
        };
        interrupted = wake;
        if (broken !== undefined) wake();
        let podEnd: string | undefined;
        let ending: ReturnType<typeof setTimeout> | undefined;
        const unhear = pods.onEnd(name, (reason) => {
          podEnd = reason;
          ending = setTimeout(wake, times.podEndsWithin);
        });
        let slow = false;
        const startsSoon = (): ReturnType<typeof setTimeout> =>
          setTimeout(() => {
            slow = true;
            wake();
          }, times.startWithin);
        let slowly = started ? undefined : startsSoon();
        stop.signal.addEventListener("abort", wake, { once: true });
        untaken = new Map();
        try {
          sent = true;
          at.send(attach ? encodeFrame({ frame: "attach", function: id }) : startFrame()).catch(() => {});
          for (;;) {
            // Above the rate of the JSON the pod breaks no rule. It is read later, so the other runs have the main thread.
            const wait = rates.wait();
            if (wait > 0) await pause(wait, interrupt.signal).catch(() => {});
            const bytes = await at.next();
            stop.signal.throwIfAborted();
            if (broken instanceof FunctionDefect) throw broken;
            if (broken !== undefined) return broken;
            if (slow) {
              return lost(`the function did not start in the pod in ${times.startWithin} ms`, { pod: true });
            }
            if (bytes === undefined) return undefined;
            if (bytes === "woken") return lost(podEnd ?? "the connection was interrupted", { pod: true });
            const { frames, fault } = reader.push(bytes);
            for (const frame of frames) {
              const end = await take(frame);
              if (end === undefined) {
                if (interrupt.signal.aborted) break;
                continue;
              }
              if (fault?.reason === "late") tellLate(fault.message);
              return end;
            }
            if (fault !== undefined && !interrupt.signal.aborted) {
              await refusal(fault.reason, fault.message);
              return lost(`the pod broke a rule of the wire: ${fault.message}`, { again: false });
            }
          }
        } finally {
          clearTimeout(slowly);
          clearTimeout(ending);
          unhear();
          stop.signal.removeEventListener("abort", wake);
          // The pod can have an answer of this connection, and nobody can hear of it now: a `taken` can be lost with the
          // connection. So the count of the function starts again at 0 with the next one, as after a restart (ADR-0090).
          for (const free of untaken?.values() ?? []) free();
          untaken = undefined;
        }

        async function take({ head, body }: Frame<FromFunction>): Promise<RunEnd | undefined> {
          switch (head.frame) {
            case "want-tree":
              // `attach` goes only to a function that started, and that one has its tree.
              if (attach) return brokeRule("the pod asked for the tree of a function that started");
              await sendTree(at, interrupt.signal);
              return undefined;
            case "place":
              // The script pod runs its most functions. The wait has no bound, as the wait for a pod has none.
              clearTimeout(slowly);
              // A pod that keeps the function is no pod that ends each connection.
              dials = 0;
              if (head.has) slowly = startsSoon();
              await report(head.has ? { event: "waited" } : { event: "waits", reason: SCRIPT_POD_FULL });
              return undefined;
            case "started":
              if (started) return undefined;
              started = true;
              clearTimeout(slowly);
              {
                const spentMs = clock.spent;
                clock.start();
                await report({ event: "started", place: { object: name, run, spentMs, startedAt: Date.now() } });
              }
              return undefined;
            case "gone":
              return lost("the pod no longer holds the function");
            case "feed":
              await report({ event: "feed", text: head.text });
              return undefined;
            case "request":
              return request(head.request, head.ask, body);
            case "taken":
              // A number with no answer on this connection frees nothing. A pod that never says it stops its own functions.
              untaken?.get(head.request)?.();
              untaken?.delete(head.request);
              return undefined;
            case "result":
              if (head.outcome === "returned") return { output: valueOf(body) };
              if (head.outcome !== "no-function") return { output: { outcome: head.outcome, message: head.message } };
              {
                const why = `the pod found no function at its address: ${head.message}`;
                // The Instance has the fault only while the pod looks for the function. A pod that ran it had it.
                if (started) return lost(why);
                throw new Error(`${why} (ADR-0090)`);
              }
          }
        }

        async function brokeRule(message: string): Promise<RunEnd> {
          await refusal("frame", message);
          return lost(`the pod broke a rule of the wire: ${message}`, { again: false });
        }

        async function request(number: number, ask: FunctionCall, body: Uint8Array): Promise<RunEnd | undefined> {
          const again = attach && (lastBefore === undefined || number <= lastBefore);
          if (last !== undefined) last = Math.max(last, number);
          const known = asked.get(number);
          if (known !== undefined) {
            known.conn = at;
            if (known.answer !== undefined) give(number, known, known.answer);
            return undefined;
          }
          // The pod can send an answered number again after an `attach`, and the handler makes that call again. After a
          // restart of the Orchestrator nobody knows the count, and it is at least that of the numbers before this one.
          const count = Math.max(calls, number - 1) + 1;
          if (o.kind === "query" && count > o.maxCalls) {
            const reason = `the Query made more than ${o.maxCalls} calls (maxCalls, ADR-0090)`;
            await refusal("request", reason);
            const sending = at.send(encodeFrame({ frame: "refused", request: number, reason })).catch(() => {});
            await before(sending, interrupt.signal);
            return undefined;
          }
          const file = ask.call !== "program" && ask.call !== "effect";
          if (!file && [...asked.values()].filter((a) => !a.file).length >= MAX_CALLS_AT_ONCE) {
            return brokeRule(`more than ${MAX_CALLS_AT_ONCE} requests are in flight`);
          }
          // No rule bounds the count of the file calls, so a function with many of them is read no further, and does not end.
          const held = body.length + (file ? MAX_HEAD_BYTES : 0);
          if (!(await inputs.take(held, interrupt.signal))) return undefined;
          calls = count;
          const entry: Asked = { conn: at, bytes: Math.max(LEAST_ANSWER, boundOf(ask)), inPod: LEAST_ANSWER, file };
          asked.set(number, entry);
          const waits = waiting();
          const asking = { function: id, run, request: number, ask, body, again, signal: running.signal, waits };
          void work(number, entry, asking).finally(() => inputs.give(held));
          return undefined;
        }
      }

      function boundOf(ask: FunctionCall): number {
        if (ask.call === "program") return 2 * ask.maxOutput;
        if (ask.call === "read") return ask.maxOutput;
        return ask.call === "effect" ? (o.handler.bodyBound?.(ask.name) ?? 0) : 0;
      }

      async function work(number: number, entry: Asked, ask: FunctionRequest): Promise<void> {
        if (!(await outputs.take(entry.bytes, running.signal))) return;
        let answer: Uint8Array;
        try {
          const got = await o.handler.ask(ask).finally(() => ask.waits(undefined));
          if (running.signal.aborted) return;
          if ("unknown" in got) throw new Error(got.unknown);
          // The bound of a call is that of its body. The answer is the whole output as JSON, which can be longer.
          const more = "answer" in got ? (got.body?.length ?? 0) - entry.bytes : 0;
          if (more > 0) {
            outputs.add(more);
            entry.bytes += more;
          }
          entry.inPod = Math.max(LEAST_ANSWER, "answer" in got ? (got.body?.length ?? 0) : 0);
          if ("refused" in got) {
            await refusal("request", got.refused);
            answer = encodeFrame({ frame: "refused", request: number, reason: got.refused.slice(0, MAX_MESSAGE) });
          } else answer = encodeFrame({ frame: "answer", request: number, answer: got.answer }, got.body);
        } catch (err) {
          if (running.signal.aborted) return;
          broken ??=
            err instanceof FunctionDefect
              ? err
              : lost(`jr2 cannot tell how request ${number} of the function ended: ${errorOf(err)}`);
          interrupted();
          return;
        }
        give(number, entry, answer);
      }

      /** Send an answer on the connection that wants it, when the pod has a place for it. Without a connection, keep it until
       * the pod asks again. */
      function give(number: number, entry: Asked, answer: Uint8Array): void {
        entry.answer = answer;
        if (entry.conn !== conn || entry.placing === true) return;
        entry.placing = true;
        const waits = waiting();
        waits(placeReason());
        void parts.podBytes.take(name, entry.inPod, running.signal).then((free) => {
          entry.placing = false;
          waits(undefined);
          if (free === undefined) return;
          if (entry.conn !== conn || untaken === undefined) return free();
          // The answer can be lost with the connection: the pod then asks again, and so does the runner.
          asked.delete(number);
          // After an `attach` the pod can ask an answered number again.
          untaken.get(number)?.();
          untaken.set(number, free);
          const done = (): void => outputs.give(entry.bytes);
          entry.conn.send(answer).then(done, done);
        });
      }

      function placeReason(): string {
        const bound = `at their bound of ${MAX_IN_FLIGHT_BYTES >> 20} MiB together (ADR-0090)`;
        return o.kind === "script" && !o.pin
          ? "an answer waits for its place in the script pod: the answers to the Scripts of this Workspace that no Script " +
              `took yet are ${bound}`
          : `an answer waits for its place in the pod of the ${o.kind === "query" ? "Query" : "Script"}: the function did ` +
              `not take its earlier answers yet, and they are ${bound}`;
      }

      /** Tell what waits while the function runs: the requests of the function and the answers to it. It gives the `waits` of
       * one of them. The status has one reason for the function: that of the one that waits for the longest time, when it
       * waited for `tellWait`. */
      function waitsInside(): () => Waits {
        const all = new Map<Waits, { reason: string; late: boolean; timer: ReturnType<typeof setTimeout> }>();
        let told: string | undefined;
        const tell = (): void => {
          const next = [...all.values()].find((one) => one.late)?.reason;
          if (next === told || running.signal.aborted) return;
          told = next;
          void report(next === undefined ? { event: "waited" } : { event: "waits", reason: next }).catch(() => {});
        };
        return () => {
          const waits: Waits = (reason) => {
            const one = all.get(waits);
            if (reason === undefined) {
              if (one === undefined) return;
              clearTimeout(one.timer);
              all.delete(waits);
            } else if (one !== undefined) one.reason = reason;
            else {
              const late = (): void => {
                all.get(waits)!.late = true;
                tell();
              };
              all.set(waits, { reason, late: false, timer: setTimeout(late, times.tellWait) });
            }
            tell();
          };
          return waits;
        };
      }

      function valueOf(body: Uint8Array): FunctionOutput<unknown> {
        const tree = plainTreeOf(body);
        const read = "reason" in tree ? tree : parseJson(o.output, "the value of the function", tree.value);
        return "reason" in read
          ? { outcome: "invalid", message: read.reason.slice(0, MAX_MESSAGE) }
          : { outcome: "returned", value: read.value };
      }
    }

    function startFrame(): Uint8Array {
      const head = { frame: "start", function: id, address: o.address, assembly: o.assembly } as const;
      return encodeFrame(
        o.kind === "query" ? { ...head, kind: "query" } : { ...head, kind: "script", cwd: o.cwd },
        input,
      );
    }
  };

  const sendTree = async (conn: FunctionConnection, interrupt: AbortSignal): Promise<void> => {
    const tree = await parts.tree(o.assembly);
    if (tree.length > MAX_ASSEMBLY_TREE_BYTES) {
      throw new Error(
        `the tree of the Assembly has ${tree.length} bytes, and its bound is ${MAX_ASSEMBLY_TREE_BYTES} (ADR-0090)`,
      );
    }
    try {
      for (let at = 0; at < tree.length; at += MAX_TREE_CHUNK_BYTES) {
        const chunk = encodeFrame({ frame: "tree" }, tree.subarray(at, at + MAX_TREE_CHUNK_BYTES));
        if (!(await before(conn.send(chunk), interrupt))) return;
      }
      await before(conn.send(encodeFrame({ frame: "tree-end" })), interrupt);
    } catch {
      // The connection ended: the read of it says so.
    }
  };

  o.signal.addEventListener("abort", onExit, { once: true });
  o.detach?.addEventListener("abort", onDetach, { once: true });
  try {
    if (o.signal.aborted) onExit();
    else if (o.detach?.aborted === true) onDetach();
    let resumed = o.resume?.lost ? undefined : o.resume;
    for (let run = o.resume === undefined ? 1 : o.resume.run + (o.resume.lost ? 1 : 0); ; run++) {
      const end = await once(run, resumed);
      resumed = undefined;
      if ("output" in end) return end.output;
      const more = end.again && (!end.started || o.kind === "query" || o.idempotent);
      const next = more && run < MAX_FUNCTION_RUNS;
      const { object } = end;
      const place =
        next && object !== undefined ? { place: { object, run, spentMs: clock.spent, lost: true } as const } : {};
      await report({ event: "lost", run, reason: end.lost, ...place });
      if (next) continue;
      const reason = more ? `each of ${run} runs was lost; the last one: ${end.lost}` : end.lost;
      const output: FunctionOutput<unknown> = { outcome: "unknown", reason };
      await report({ event: "ended", output });
      return output;
    }
  } finally {
    clock.stop();
    o.signal.removeEventListener("abort", onExit);
    o.detach?.removeEventListener("abort", onDetach);
  }
}

/** End a function in a live pod to which no connection is open. It dials the pod until the pod took the end, or until
 * `signal` aborts, and then it rejects:
 * the pod keeps a function that reaches nothing, because nobody answers its requests. The function of a pod that is gone
 * ended with it. */
export async function endFunction(
  parts: Pick<FunctionRunnerParts, "pods" | "connect" | "times">,
  object: string,
  id: string,
  signal: AbortSignal,
): Promise<void> {
  const { dialAgain, dialAgainMost } = { ...TIMES, ...parts.times };
  for (let wait = dialAgain; ; wait = Math.min(wait * 2, dialAgainMost)) {
    try {
      const pod = await parts.pods.ready(object, { signal, waits: () => {} });
      const conn = await openFunction(pod, { signal, ...(parts.connect ? { connect: parts.connect } : {}) });
      conn.send(encodeFrame({ frame: "attach", function: id })).catch(() => {});
      if (await conn.end(() => {}).taken) return;
      throw new Error("the pod did not take the end of the function");
    } catch (err) {
      if (err instanceof FunctionPodEnded) return;
      if (signal.aborted || err instanceof FunctionValueFault) throw err;
      await pause(wait, signal);
    }
  }
}

/** The input as the body of `start`. */
function inputOf(o: FunctionRunOptions): Uint8Array {
  const text = o.input === undefined ? undefined : JSON.stringify(o.input);
  const input = Buffer.from(text ?? "", "utf8");
  if (input.length <= MAX_INPUT_BYTES) return input;
  throw new Error(
    `the input of the function is ${input.length} bytes as JSON, and its bound is ${MAX_INPUT_BYTES} (ADR-0090)`,
  );
}

/** Wait for `sending`. False: `signal` aborted first. */
function before(sending: Promise<void>, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    sending.then(() => resolve(true), reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) resolve(false);
  });
}

/** Wait `ms`, or reject when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
