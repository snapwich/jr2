// The one entry of a Script and of a Query (ADR-0067, ADR-0090): from the invoke of a state to the outcome of the function.
// The two Effects give what differs, their FunctionHandler, and nothing else calls `runFunction`.
//
// The entry refuses a function that has no address in the Machine of the run, makes the input and the working directory from
// the input of the state, finds the Workspace object of a Script, and keeps the row of the ledger:
//
//   intent    before the first pod is asked for, and again with each new place, so before each `start` frame leaves.
//   settled   before the runner deletes the pod or forgets the result. It names the run (`ends`) until the handler ended the
//             programs of that run: a function can have its outcome while a program runs.
//   aborted   when the state exits (function-effect.ts).
//
// After a restart of the Orchestrator, an intent row with a place goes on with the function in its pod: the count of the runs
// and the clock of the timeout are those of the place. The place of a lost run goes on with the next run. An intent row with no
// place starts the function: nothing was sent.

import type { AnyActorRef } from "xstate";
import { errorOf, orchestratorLine } from "../lib/log.ts";
import { ambientHandlesFor, type AmbientHandles } from "../turns/ambient.ts";
import { boundMachineFor } from "../turns/vocabulary.ts";
import { boundRun, type AnyActorSystem, type RunBinding } from "../turns/registration.ts";
import {
  COMMIT_ID_FORM,
  echoedValue,
  functionSpent,
  isCommitId,
  worktreePathFault,
  type EffectMarker,
  type EffectRow,
  type FunctionEnds,
  type ScriptPrograms,
  programsGone,
} from "./effect.ts";
import { SCRIPT_CLONE } from "./effector-wire.ts";
import { childOf, machineOf } from "./effect-waits.ts";
import type { FunctionDefinition } from "./function-effect.ts";
import type { FunctionWorkspace } from "./function-pods.ts";
import { functionIdOf, runFunction, type FunctionHandler, type FunctionReport } from "./function-run.ts";
import { MAX_FUNCTION_RUNS, MAX_INPUT_BYTES, notPlainTree } from "./function-wire.ts";
import { notPlain } from "./output-schema.ts";
import type { QueryParts } from "./query-effect.ts";
import type { FunctionOutput, ScriptParts } from "./script-effect.ts";

/** The most `function-refused` lines of one function for each reason (ADR-0087). A hostile pod can cause a refusal with each
 * frame, and a write to the log holds the main thread. */
const REFUSAL_LINES = 10;

/** The intent row of a function. */
type Intent = Extract<EffectRow, { state: "intent"; kind: "script" | "query" }>;

/** The invoke of one Script or Query, as its slot has it. */
export type FunctionInvoke<Parts extends ScriptParts | QueryParts = ScriptParts | QueryParts> = {
  readonly self: AnyActorRef;
  readonly system: AnyActorSystem;
  /** The id of the Effect. */
  readonly id: string;
  /** The input of the state. */
  readonly input: unknown;
  readonly parts: Parts;
  readonly definition: FunctionDefinition;
  /** The state exits. */
  readonly exit: AbortSignal;
  /** The host parks the run. */
  readonly park: AbortSignal;
  /** The count that the slot and this entry share: the slot writes the row of an exit. */
  readonly count: PartCount;
};

/** How many programs a Script started, or how many calls a Query made, in all runs of the function. */
export type PartCount = { parts: number };

/** The count as the row of the ledger has it. */
export const countedOf = (count: PartCount | undefined): { parts?: number } =>
  count !== undefined && count.parts > 0 ? { parts: count.parts } : {};

/** What the entry gives to the maker of a handler. */
export type FunctionSeat<Parts extends ScriptParts | QueryParts = ScriptParts | QueryParts> = {
  /** The id of the Effect. The id of a run of the function starts with it (`FunctionRequest.function`). */
  readonly id: string;
  readonly slot: string;
  readonly self: AnyActorRef;
  readonly parts: Parts;
  readonly definition: FunctionDefinition;
  /** The run: its ports (`effector`, `commandPods`, `harnessPinned`), its id and its Assembly. */
  readonly binding: RunBinding;
  /** What the function gets as its input: checked, and with the commit (`sha`) of a pinned Script. */
  readonly input: unknown;
  /** Of a Script: the handles of its Workspace, its Worktree when the Workspace has Repo Slots, and `$.cwd`. */
  readonly ambient?: AmbientHandles;
  readonly worktree?: string;
  readonly cwd?: string;
  /** A marker on the feed of the run, for this Effect. */
  readonly mark: (marker: Omit<EffectMarker, "kind" | "slot" | "effect">) => void;
  /** What the handler kept on the row of the ledger before a restart of the Orchestrator. */
  readonly kept: Readonly<Record<string, unknown>> | undefined;
  /** Keep plain data on the row of the ledger, and the programs of a Script with it. It is on the disk when this returns.
   * After the end of the function it does nothing. */
  readonly keep: (data: Record<string, unknown>, programs?: ScriptPrograms) => void;
  /** Say the programs of a Script, for `RunStatus.functions` and `jr2 status` (ADR-0090). They are on the disk when
   * this returns. After the end of the function it does nothing: a program that has no outcome then is one that jr2 ended with the
   * Script. */
  readonly programs: (programs: ScriptPrograms) => void;
  /** Count one program that the Script starts, or one call that the Query makes. It gives the place of that one among all of
   * them, from 1. The next write of the row has the count. */
  readonly part: () => number;
};

/** Makes the handler of one function. It starts nothing: the entry calls it before it asks for a pod. A throw is a defect:
 * the state takes `onError`, and no row is written. `invalid`: the input of the state has a word that an Agent or a Chart
 * can say, and it is wrong: that is the outcome, and nothing starts. */
export type HandlerOf<Parts extends ScriptParts | QueryParts = ScriptParts | QueryParts> = (
  seat: FunctionSeat<Parts>,
) => FunctionHandler | { readonly invalid: string };

/**
 * Run the function of one Script or Query, or go on with it after a restart. It gives the outcome, or undefined when the
 * state exited, the host parks the run or the Orchestrator stops: then nobody waits for one. It rejects for a defect of the
 * Machine or of the Instance, which is the `onError` of the state.
 */
export async function startFunction<Parts extends ScriptParts | QueryParts>(
  invoke: FunctionInvoke<Parts>,
  handlerOf: HandlerOf<Parts>,
): Promise<FunctionOutput<unknown> | undefined> {
  const { self, id, parts, definition, exit, park, count } = invoke;
  const slot = typeof self.src === "string" ? self.src : self.id;
  const what = `${parts.kind} "${slot}"`;
  const binding = boundRun(invoke.system);
  const now = (): string => new Date().toISOString();
  const child = childOf(self);
  const mark: FunctionSeat["mark"] = (marker) =>
    binding?.marker?.({ kind: "effect", slot, ...machineOf(self), effect: id, ...marker });
  /** The row of the ledger as this call last wrote or read it. */
  let last: EffectRow | undefined;
  /** The row has the outcome: nothing that the handler still says counts. */
  let settled: Extract<EffectRow, { state: "settled" }> | undefined;
  const settle = (output: FunctionOutput<unknown>, ends?: FunctionEnds): FunctionOutput<unknown> => {
    const spent = { ...functionSpent(last), ...countedOf(count), child };
    settled = { state: "settled", kind: parts.kind, slot, ...spent, ...(ends ? { ends } : {}), output, at: now() };
    binding?.recordEffect?.(id, settled);
    mark({ stage: "settled", output: output as EffectMarker["output"] });
    return output;
  };

  /** The end of the programs is done, or jr2 gave it up. False: the Orchestrator stops and nothing ended them (`done`), so the
   * next process ends them, and only then gives the outcome. */
  const programsEnded = (done: boolean): boolean => {
    if (settled?.ends === undefined) return true;
    if (park.aborted || (binding?.functions?.stopping.aborted && !done)) return false;
    const { ends: _ends, ...rest } = settled;
    settled = rest;
    binding?.recordEffect?.(id, settled, "with-transition");
    return true;
  };
  /** Delete each object of an Effect that ended, when the last process did not. Nobody waits for it. */
  const releaseObjects = (): void => {
    if (binding?.functions === undefined || (parts.kind === "script" && !parts.pin)) return;
    const { runner, stopping } = binding.functions;
    // It rejects only when the Orchestrator stops.
    void runner.pods.releaseEffect(id, stopping).catch(() => {});
  };
  const seatOf = (
    read: Exclude<ReturnType<typeof inputOf>, { fault: string }>,
    ambient: AmbientHandles | undefined,
    ledger: Pick<FunctionSeat, "kept" | "keep" | "programs">,
  ): FunctionSeat<Parts> => ({
    id,
    slot,
    self,
    parts,
    definition,
    binding: binding!,
    input: read.input,
    ...(ambient !== undefined ? { ambient } : {}),
    ...(read.worktree !== undefined ? { worktree: read.worktree } : {}),
    ...(read.cwd !== undefined ? { cwd: read.cwd } : {}),
    mark,
    part: () => ++count.parts,
    ...ledger,
  });

  const found = binding?.effectRow?.(id);
  last = found;
  if (found?.state === "settled") {
    // Settled before the restart, its transition unsaved: the output is delivered, and no function runs.
    settled = found;
    releaseObjects();
    await Promise.resolve();
    if (found.ends !== undefined) {
      const { function: run, kept } = found.ends;
      let done = false;
      try {
        const ambient = parts.kind === "script" ? ambientHandlesFor(self) : undefined;
        const read = inputOf(what, invoke, ambient);
        if ("fault" in read) throw new Error(read.fault);
        const handler = handlerOf(seatOf(read, ambient, { kept, keep: () => {}, programs: () => {} }));
        if ("invalid" in handler) throw new Error(handler.invalid);
        // The handler logs its own failure.
        done = await handler.end(run).then(
          () => true,
          () => false,
        );
      } catch (err) {
        // Nothing can end them here. The outcome holds, and each program ends with its own timeout.
        const at = [
          ["run", binding!.runId],
          ["slot", slot],
          ["effect", id],
          ["function", run],
        ] as const;
        console.error(orchestratorLine("function-end-failed", ...at, ["error", errorOf(err)]));
      }
      if (!programsEnded(done)) return undefined;
    }
    return found.output as FunctionOutput<unknown>;
  }
  if (found?.state === "aborted") {
    releaseObjects();
    return settle({ outcome: "unknown", reason: "its state exited while it ran; not run again" });
  }
  const before = found?.state === "intent" && isFunctionRow(found) ? found : undefined;
  if (before?.defect !== undefined) {
    // The last process gave the function up, and the transition to `onError` was not saved.
    releaseObjects();
    throw new Error(before.defect);
  }

  const functions = binding?.functions;
  if (binding === undefined || functions === undefined) {
    throw new Error(`${what}: this Orchestrator has no cluster, and a function runs in a pod of its own (ADR-0090)`);
  }
  const { assembly } = binding;
  if (assembly === undefined) {
    throw new Error(`${what}: its run holds no Assembly, and the pod of a function gets the tree of one (ADR-0090)`);
  }
  const address = binding.functionAddress?.(definition);
  if (address === undefined) {
    throw new Error(
      `${what} has no address in the Machine of its run, so no pod can find its function: it was made at run time, or it ` +
        "has no key of `actors`. Write it at the top of the workflow file or in lib/, and name it in `actors` (ADR-0090)",
    );
  }

  // --- The input ---------------------------------------------------------------------------------------------
  const ambient = parts.kind === "script" ? ambientHandlesFor(self) : undefined;
  if (parts.kind === "script" && ambient === undefined) {
    throw new Error(
      `${what} is in no Workspace, and a Script starts its programs in the Sandbox of one: invoke it from the body of a ` +
        "workspace() (ADR-0090)",
    );
  }
  const read = inputOf(what, invoke, ambient);
  // A word that an Agent or a Chart can say, so it is output (ADR-0067).
  if ("fault" in read) return settle({ outcome: "invalid", message: `the input of the state: ${read.fault}` });

  count.parts = before?.parts ?? 0;
  let row: Intent = { state: "intent", kind: parts.kind, slot, at: now(), ...before, child };
  const save = (more: Partial<Intent>): void => {
    // The function ended, or its state exited: its row says so, and nothing that comes later counts.
    if (settled || exit.aborted) return;
    last = row = { ...row, ...more, ...countedOf(count) };
    binding.recordEffect?.(id, row);
  };
  const made = handlerOf(
    seatOf(read, ambient, {
      kept: row.kept,
      keep: (kept, programs) => save({ kept, ...(programs !== undefined ? { programs } : {}) }),
      programs: (programs) => save({ programs }),
    }),
  );
  if ("invalid" in made) return settle({ outcome: "invalid", message: `the input of the state: ${made.invalid}` });
  /** The handler could not end the programs of a run. */
  let endFailed = false;
  /** The last run whose programs the handler ended. */
  let endedRun: string | undefined;
  const handler: FunctionHandler = {
    ...made,
    ask: (request) => made.ask(request),
    end: (run) =>
      made.end(run).then(
        () => void (endedRun = run),
        (err: unknown) => {
          endFailed = true;
          throw err;
        },
      ),
  };

  // --- The Workspace -----------------------------------------------------------------------------------------
  const detach = AbortSignal.any([park, functions.stopping]);
  const over = AbortSignal.any([exit, detach]);
  let workspace: FunctionWorkspace | undefined = row.workspace;
  if (ambient !== undefined && workspace === undefined) {
    workspace = await unless(over, functions.workspaceOf(ambient));
    if (over.aborted) return undefined;
    if (workspace === undefined) {
      const reason = `the Workspace object "${ambient.sandbox}" of its Sandbox is gone; nothing was started`;
      return settle({ outcome: "unknown", reason });
    }
  }
  save({ ...(workspace !== undefined ? { workspace } : {}) });

  // --- The run ------------------------------------------------------------------------------------------------
  /** A run of the function started, also in an earlier process. */
  let everStarted = row.place !== undefined && (row.place.startedAt !== undefined || row.place.spentMs > 0);
  let since: string | undefined;
  let lost: string | undefined;
  /** The refusals of this function by their reason. */
  const refusals = new Map<string, number>();
  const refusedLine = (reason: string, last: readonly [string, string | number]): void =>
    console.error(
      orchestratorLine(
        "function-refused",
        ["run", binding.runId],
        ["slot", slot],
        ["effect", id],
        ["reason", reason],
        last,
      ),
    );
  const report = (told: FunctionReport): void => {
    if (told.event === "refusal") {
      binding.tap?.({ type: "function-refused", labels: { kind: parts.kind, reason: told.reason } });
    }
    if (exit.aborted) return;
    switch (told.event) {
      case "waits":
        since ??= now();
        binding.functionWaits?.(id, { kind: parts.kind, child, slot, message: told.reason, since });
        return;
      case "waited":
        since = undefined;
        binding.functionWaits?.(id, undefined);
        return;
      case "pod":
        save({ place: told.place });
        return;
      case "taken":
        binding.tap?.({ type: "script-pod-taken", labels: { result: told.from } });
        return;
      case "started": {
        since = undefined;
        binding.functionWaits?.(id, undefined);
        save({ place: told.place });
        const { run, startedAt = Date.now() } = told.place;
        if (!everStarted) {
          everStarted = true;
          const labels = { kind: parts.kind };
          binding.tap?.({
            type: "function-started",
            at: startedAt,
            startedAt: Date.parse(row.at),
            effectId: id,
            labels,
          });
        }
        mark({ stage: "started", text: run === 1 ? address.file : `${address.file}: ${againText(run, lost)}` });
        return;
      }
      case "feed":
        mark({ stage: "output", by: "function", text: `${told.text}\n` });
        return;
      case "lost":
        lost = told.reason;
        if (told.place !== undefined) save({ place: told.place });
        return;
      case "refusal": {
        const count = (refusals.get(told.reason) ?? 0) + 1;
        refusals.set(told.reason, count);
        if (count <= REFUSAL_LINES) refusedLine(told.reason, ["msg", told.message]);
        return;
      }
      case "ended":
        settle(
          told.output,
          row.place && {
            function: functionIdOf(id, row.place.run),
            ...(row.kept !== undefined ? { kept: row.kept } : {}),
          },
        );
    }
  };
  const shared = {
    id,
    run: binding.runId,
    address,
    assembly,
    input: read.input,
    output: definition.output,
    timeoutMs: parts.timeoutMs,
    handler,
    signal: exit,
    detach,
    report,
    ...(row.place !== undefined ? { resume: row.place } : {}),
  };
  try {
    const output = await runFunction(
      functions.runner,
      parts.kind === "query"
        ? { ...shared, kind: "query", maxCalls: parts.maxCalls }
        : {
            ...shared,
            kind: "script",
            idempotent: parts.idempotent,
            pin: parts.pin,
            workspace: workspace!,
            cwd: read.cwd!,
          },
    );
    return programsEnded(settled?.ends?.function === endedRun) ? output : undefined;
  } catch (err) {
    if (over.aborted) return undefined;
    save({ defect: String((err as Error)?.message ?? err).slice(0, 2000) });
    throw err;
  } finally {
    for (const [reason, count] of refusals) {
      if (count > REFUSAL_LINES) refusedLine(reason, ["more", count - REFUSAL_LINES]);
    }
    binding.functionWaits?.(id, undefined);
    // The runner ended the programs before it gave its word. When it could not, the next restore tries again.
    if (exit.aborted && !endFailed) programsGone(binding, id);
  }
}

const isFunctionRow = (row: EffectRow): row is Intent => row.kind === "script" || row.kind === "query";

const againText = (run: number, lost: string | undefined): string =>
  `run ${run} of at most ${MAX_FUNCTION_RUNS}${lost !== undefined ? `, because the one before was lost: ${lost}` : ""}`;

/** The input of the function and the folder where its programs start, or why an input that a person, an Agent or a Chart
 * gave is wrong. It throws for what only the Machine can have wrong. */
function inputOf(
  what: string,
  { self, parts, definition, input }: FunctionInvoke,
  ambient: AmbientHandles | undefined,
): { input: unknown; worktree?: string; cwd?: string } | { fault: string } {
  if (parts.kind === "query" || ambient === undefined) return checked(definition, input);
  if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
    throw new Error(`${what}: its input is not an object (ADR-0090)`);
  }
  const { worktree, ...rest } = (input ?? {}) as Record<string, unknown>;
  const slots = Object.keys(ambient.repos);
  if (worktree === undefined && slots.length > 0) {
    throw new Error(
      `${what} runs under a Workspace with Repo Slots (${slots.join(", ")}) and its input names no \`worktree\`: say ` +
        "which, a Worktree that a cut gave or `<slot>/default` (ADR-0090)",
    );
  }
  const fault = worktree === undefined ? undefined : worktreePathFault(worktree, ambient);
  if (fault !== undefined) return { fault };
  const place = worktree === undefined ? { cwd: "/work" } : { cwd: worktree as string, worktree: worktree as string };
  if (!parts.pin) {
    const got = checked(definition, rest);
    return "fault" in got ? got : { ...got, ...place };
  }
  // Its programs run in the Command pod, on the clone there. The Worktree says which Repo Slot it is.
  const pinned = { cwd: SCRIPT_CLONE, worktree: place.worktree };
  const { sha, ...own } = rest;
  if (!isCommitId(sha)) {
    // A state of a Chart got it from a reference: an Agent gave it, as it can give a wrong Worktree.
    if (self._parent !== undefined && boundMachineFor(self._parent) !== undefined) {
      return { fault: `its sha is ${echoedValue(sha)}, which is no full commit id: ${COMMIT_ID_FORM}` };
    }
    throw new Error(`${what} (pin): its input's sha is not a full commit id (ADR-0090)`);
  }
  const got = checked(definition, own);
  return "fault" in got ? got : { input: { ...(got.input as object), sha }, ...pinned };
}

/** The input after the `input` schema of the definition. With no schema nothing read what the state gives, so the function
 * gets none of it: `{}` for a Script, and no input for a Query (ADR-0090). */
function checked(definition: FunctionDefinition, input: unknown): { input: unknown } | { fault: string } {
  if (definition.input === undefined) return { input: definition.kind === "script" ? {} : undefined };
  // Before the schema too: a `transform` or a `refine` in it is code of the author, and it runs on this thread.
  const given = notPlainTree(input);
  if (given !== undefined) return { fault: `the function cannot get it: ${given}` };
  try {
    const parsed = definition.input.safeParse(input);
    if (parsed.success) {
      const fault = parsed.data === undefined ? undefined : valueFault(parsed.data);
      return fault === undefined ? { input: parsed.data } : { fault: `the input schema gave a value that ${fault}` };
    }
    const said = parsed.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    return { fault: `the input schema refused it — ${said.join("; ")}`.slice(0, 2000) };
  } catch (err) {
    return { fault: `the input schema did not read it: ${String((err as Error)?.message ?? err)}`.slice(0, 2000) };
  }
}

/** Why the function cannot get this value as its input, or undefined. A Chart or a pick can give a value that a wide schema
 * takes: one that is deep or large, or that has a key such as `constructor`. */
function valueFault(value: unknown): string | undefined {
  // The first walk has no recursion, so the ones after it meet only a value of a bounded depth.
  const tree = notPlainTree(value);
  if (tree !== undefined) return `the function cannot get: ${tree}`;
  // The function gets it as JSON, so a value that JSON changes would not be the one that the schema gave.
  const plain = notPlain(value);
  if (plain !== undefined) return `is not plain JSON: ${plain}`;
  const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  return bytes > MAX_INPUT_BYTES
    ? `the function cannot get: it is ${bytes} bytes as JSON, and the bound is ${MAX_INPUT_BYTES}`
    : undefined;
}

/** What `promise` gives, or undefined when `signal` aborts first. */
function unless<T>(signal: AbortSignal, promise: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve(undefined);
    const onAbort = (): void => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
