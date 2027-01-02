// The `command` Effect (ADR-0067): an actor slot that runs one program. This module runs it in the
// Workspace's Sandbox, as call 1 of the Harness's `/exec/:id/calls`. A command with a secret, a `pin`
// or `files` runs in a Command pod (`podCommandWith`, sandbox-effect.ts). command-parts.ts has the
// options, their checks and the forms of the output. `worktree()` is a cut that jr2 writes
// (worktree.ts), and it shares this module's ledger rules over the older `/exec/:id`. effect.ts states
// what makes an Effect safe to restart.
//
// The port factory is the dependency, as for `agentActorWith`: `commandWith(() => fake, argv)` is
// the seam, and `command()` binds it to the real wire client.

import {
  inCommandPod,
  worktreePathFault,
  needsASlot,
  type Arg,
  type EffectLogic,
  type AnyCommandOutput,
  type CommandOutput,
  type CommandParts,
  type FileAt,
  type OpenCommandParts,
  type EffectSnapshot,
  type Unknown,
  type EffectMarker,
  type EffectRow,
  programsGone,
  type ProgramsLeft,
} from "./effect.ts";
import {
  argvFault,
  argvOf,
  commandParts,
  notStarted,
  sandboxOutputBound,
  sandboxOutputOf,
  type CommandInput,
  type CommandOptions,
  type CommandOutputOf,
  type OpenCommandInput,
  type RefusedCommandOptions,
  type SecretsOpenParts,
} from "./command-parts.ts";
import { ExecMalformed, type ExecPort, type ExecPortFactory } from "../turns/exec-port.ts";
import { effectWaits, machineOf } from "./effect-waits.ts";
import { followCall, keptWithin, retrying, startOnce } from "./exec-drive.ts";
import {
  openPartsOf,
  openEffectLogic,
  effectBindingShape,
  type OpenOf,
  type OpenEffect,
  type EffectBinding,
} from "./open-effect.ts";
import { open } from "../turns/open.ts";
import { createExecPort } from "../turns/harness-client.ts";
import { harnessWireOf } from "../turns/harness-transport.ts";
import type { WorktreeOutput, WorktreeReady } from "./worktree.ts";
import { sandboxEffectorPort, podCommandWith } from "./sandbox-effect.ts";
import { bindOpenSecretIn } from "./http-parts.ts";
import type { AnyActorRef, ActorLogic, EventObject } from "xstate";
import type { EffectorPortFactory } from "./effector-wire.ts";
import {
  handoffShapeFault,
  handoffSourceOf,
  type HandoffCarrier,
  type HandoffSource,
  type Handoff,
} from "./handoff.ts";
import { randomUUID } from "node:crypto";
import { ambientHandlesFor, enclosingHandlesFor, type AmbientHandles } from "../turns/ambient.ts";
import { boundRun, type AnyActorSystem } from "../turns/registration.ts";
import {
  MAX_EXEC_HEAD_BYTES,
  MAX_EXEC_OUTPUT_BYTES,
  type ExecCall,
  type ExecOutcome,
  type ExecRequest,
  type ExecRead,
} from "@jr2/agent-protocol/wire";

// --- The actor logic -----------------------------------------------------------------------------

type Settle = { type: "jr2.effect.settle"; output: unknown };
type Fault = { type: "jr2.effect.error"; error: unknown };

/** The work root of a Sandbox pod (ADR-0004): where a command runs in a Workspace with no Repo Slot. */
const WORK_ROOT = "/work";

/** The running side of one live Effect actor — what its stop reads. `timeoutMs`: how long its stop
 * keeps sending the kill — past it the Harness's own timer has ended the group. */
type Running = { controller: AbortController; kill?: () => Promise<void>; timeoutMs: number };
const running = new WeakMap<AnyActorRef, Running>();

/** An entry of argv: a literal, a slot that the input fills, or the path of a file of `files`. */
type Argv = readonly (string | Arg | FileAt)[];

/**
 * A `command` Effect's slot logic over an injected port factory — the seam `command()` and the
 * unit tests share. `argv` is never shell text: an `arg("x")` entry is ONE argument, filled from
 * the input's `x`.
 */
export function commandWith<const Opt extends CommandOptions = {}>(
  portFactory: ExecPortFactory,
  argv: typeof open,
  options?: Opt & RefusedCommandOptions<Opt>,
  effectorPorts?: EffectorPortFactory,
): EffectLogic<OpenCommandInput<Opt>, CommandOutputOf<Opt>, OpenEffect<"argv" | SecretsOpenParts<Opt>>>;
export function commandWith<
  const A extends readonly [string | Arg, ...(string | Arg | FileAt)[]],
  const Opt extends CommandOptions = {},
>(
  portFactory: ExecPortFactory,
  argv: A,
  options?: Opt & RefusedCommandOptions<Opt>,
  effectorPorts?: EffectorPortFactory,
): EffectLogic<CommandInput<A, Opt>, CommandOutputOf<Opt>, OpenOf<SecretsOpenParts<Opt>>>;
export function commandWith(
  portFactory: ExecPortFactory,
  argv: Argv | typeof open,
  options: CommandOptions = {},
  effectorPorts: EffectorPortFactory = sandboxEffectorPort,
  // The implementation of the overloads above: each one states the input type.
): EffectLogic<any, any> {
  const build = commandWith as (
    ...args: [ExecPortFactory, unknown, CommandOptions, EffectorPortFactory]
  ) => EffectLogic<unknown, unknown>;
  if (argv === open) {
    // An Open argv (ADR-0054): the options are checked now, by the same constructor a bound one
    // goes through — a probe argv takes the composer's place — and the unbound logic carries the
    // parts with the sentinel in the argv's place. Binding calls this constructor again, whole.
    const parts: OpenCommandParts = { ...commandParts(["<open>"], options), argv: open };
    return openCommandOf(parts, (binding) =>
      build(portFactory, binding.argv ?? open, bindCommand(binding, options), effectorPorts),
    );
  }
  if (!Array.isArray(argv)) {
    throw new Error("command(argv): argv is a non-empty list — each entry one argument, never shell text");
  }
  const parts = commandParts(argv as Argv, options);
  if (parts.openSecret) {
    // An Open secret in its `secrets` (ADR-0054): a command whose secret the composer names.
    return openCommandOf(parts, (binding) => build(portFactory, argv, bindCommand(binding, options), effectorPorts));
  }
  // What the command names is the placement (ADR-0067): a Command pod runs it, or the Sandbox.
  if (inCommandPod(parts)) return podCommandWith(effectorPorts, parts, options.output);
  return sandboxCommand(portFactory, parts, { schema: options.output });
}

/** The logic of `worktree()`: the kit's cut, a step of the Harness (worktree.ts). `carrier`: what
 * carries a Handoff's files (ADR-0080). */
export function cutWith(
  portFactory: ExecPortFactory,
  argv: Argv,
  cut: NonNullable<CommandParts["cut"]>,
  options: Pick<CommandOptions, "timeout">,
  carrier?: HandoffCarrier,
): EffectLogic<unknown, WorktreeOutput> {
  return sandboxCommand(portFactory, commandParts(argv, options, cut), { carrier }) as EffectLogic<
    unknown,
    WorktreeOutput
  >;
}

/** What a command in the Sandbox has beside its parts. */
type Beside = { schema?: CommandOptions["output"]; carrier?: HandoffCarrier };

function sandboxCommand(
  portFactory: ExecPortFactory,
  parts: CommandParts,
  beside: Beside,
): EffectLogic<unknown, AnyCommandOutput | WorktreeOutput> {
  type I = unknown;
  type O = AnyCommandOutput | WorktreeOutput;
  const logic: ActorLogic<EffectSnapshot<O, I>, EventObject, I> = {
    getInitialSnapshot: (_scope, input) => ({
      status: "active",
      output: undefined,
      error: undefined,
      input,
      effectId: randomUUID(),
    }),
    transition: (snapshot, event, { self, system }) => {
      if (snapshot.status !== "active") return snapshot;
      if (event.type === "jr2.effect.settle") {
        return { ...snapshot, status: "done", output: (event as Settle).output as O, input: undefined };
      }
      if (event.type === "jr2.effect.error") {
        return { ...snapshot, status: "error", error: (event as Fault).error, input: undefined };
      }
      if (event.type === "xstate.stop") {
        stopped(self, system, snapshot.effectId, parts);
        return { ...snapshot, status: "stopped", input: undefined };
      }
      return snapshot;
    },
    start: (snapshot, { self, system }) => {
      if (snapshot.status !== "active") return;
      const run: Running = { controller: new AbortController(), timeoutMs: parts.timeoutMs };
      running.set(self, run);
      void drive(self, system, snapshot, parts, portFactory, run, beside).catch((error: unknown) => {
        if (run.controller.signal.aborted) return;
        if (self.getSnapshot().status === "active") self.send({ type: "jr2.effect.error", error } as Fault);
      });
    },
    getPersistedSnapshot: (snapshot) => snapshot,
  };
  return Object.assign(logic, { effect: parts });
}

/** The slot's name as its parent invoked it — what the ledger and the feed call the Effect. */
const slotOf = (self: AnyActorRef): string => (typeof self.src === "string" ? self.src : self.id);

/** How many times a marked Effect goes out again after a Harness that lost it. Bounded, so that a
 * Harness in a crash loop ends the wait: the Effect settles `unknown`, and the Machine routes. */
const RESENDS = 3;

/** What a cut's program answers: its last line. Anything else is a cut that did not end. */
function cutOutputOf(raw: ExecOutcome | Unknown): WorktreeOutput {
  if (raw.outcome === "unknown") return raw;
  const tail = "tail" in raw && typeof raw.tail === "string" ? raw.tail : "";
  if (raw.outcome === "exited" && raw.code === 0) {
    try {
      const answer = JSON.parse(tail.trim().split("\n").pop() ?? "") as { outcome?: unknown };
      if (answer.outcome === "ready" || answer.outcome === "refused") return answer as WorktreeOutput;
    } catch {
      // Falls through: the program said no answer.
    }
  }
  return { outcome: "unknown", reason: `the cut ended ${raw.outcome} with no answer: ${tail.slice(-400)}` };
}

/** What a cut was asked for: the Repo Slot and the path of its input, and the branch that the
 * Orchestrator sent — the input's `branch`, the Handoff's branch that the ledger check found, or
 * none for a detached cut. A `ready` cut's row keeps these, never the answer's (ADR-0067). */
function cutAskedOf(
  input: unknown,
  source: HandoffSource | undefined,
): { slot: string; path: string; branch: string | null } | undefined {
  const given = (input ?? {}) as { path?: unknown; branch?: unknown; detach?: unknown };
  if (typeof given.path !== "string") return undefined;
  const slot = given.path.split("/")[2];
  if (slot === undefined) return undefined;
  if (source !== undefined) return { slot, path: given.path, branch: source.branch };
  if (given.detach !== undefined) return { slot, path: given.path, branch: null };
  return typeof given.branch === "string" ? { slot, path: given.path, branch: given.branch } : undefined;
}

/** Which field of a `ready` answer is not what the cut was asked for, or undefined. */
function cutAnswerFault(
  answer: WorktreeReady,
  asked: { slot: string; path: string; branch: string | null },
): string | undefined {
  for (const key of ["slot", "path", "branch"] as const) {
    if (answer[key] !== asked[key]) {
      return `it names ${key} ${JSON.stringify(answer[key])}, and the cut was asked for ${JSON.stringify(asked[key])}`;
    }
  }
  if (typeof answer.head !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(answer.head)) {
    return `its head ${JSON.stringify(answer.head)} is not a full commit id`;
  }
  return undefined;
}

/** Why a cut's input cannot go to the Harness, or undefined. The door checked a Chart's literals; a
 * reference, a pick param or a mapper can still say this. No exec, no fetch. */
function cutFaultOf(input: unknown, ambient: AmbientHandles): string | undefined {
  const given = (input ?? {}) as {
    path?: unknown;
    branch?: unknown;
    detach?: unknown;
    from?: unknown;
    handoff?: unknown;
  };
  const fault = worktreePathFault(given.path, ambient, { cut: true });
  if (fault !== undefined) return fault;
  if (given.handoff !== undefined) {
    if (given.detach !== undefined) return "a cut at a Handoff takes no `detach`: it makes a branch";
    if (given.from !== undefined) return "a cut at a Handoff takes no `from`: the Handoff's commit is the start";
    if (given.branch !== undefined && typeof given.branch !== "string") return "a cut's `branch` is a string";
    return handoffShapeFault(given.handoff);
  }
  if ((given.branch === undefined) === (given.detach === undefined))
    return "a cut names a branch, a commit in `detach`, or a `handoff`";
  if (given.detach !== undefined && given.from !== undefined) return "a detached cut takes no `from`";
  for (const key of ["branch", "detach", "from"] as const) {
    if (given[key] !== undefined && typeof given[key] !== "string") return `a cut's \`${key}\` is a string`;
  }
  return undefined;
}

/** The cut's one argument: its input, its id (a re-send answers the first `found`), its static
 * `expect`, the base, sent each time, so that no checkout of an Agent's can move it, and the
 * Effect's timeout, so that the cut's ask for its large files ends in time to answer `refused`.
 * A cut at a Handoff sends what the ledger check found, never the input's fields: the branch and
 * the commit, with the static `expect` and no base (ADR-0080). */
function cutRequestOf(
  id: string,
  input: unknown,
  parts: CommandParts,
  ambient: AmbientHandles,
  source?: HandoffSource,
): string {
  const given = (input ?? {}) as { path: string; branch?: string; detach?: string; from?: string };
  if (source !== undefined) {
    return JSON.stringify({
      id,
      path: given.path,
      branch: source.branch,
      handoff: source.head,
      ...(parts.cut?.expect ? { expect: parts.cut.expect } : {}),
      timeoutMs: parts.timeoutMs,
    });
  }
  const slot = given.path.split("/")[2]!;
  const base = ambient.bases?.[slot];
  return JSON.stringify({
    id,
    path: given.path,
    ...(given.branch !== undefined ? { branch: given.branch } : {}),
    ...(given.detach !== undefined ? { detach: given.detach } : {}),
    ...(given.from !== undefined ? { from: given.from } : {}),
    ...(given.branch !== undefined && parts.cut?.expect ? { expect: parts.cut.expect } : {}),
    ...(base !== undefined ? { base } : {}),
    timeoutMs: parts.timeoutMs,
  });
}

/** Run, re-attach to, or deliver one Effect, by its ledger row (see the module header). */
async function drive<I, O>(
  self: AnyActorRef,
  system: AnyActorSystem,
  snapshot: EffectSnapshot<O, I>,
  parts: CommandParts,
  portFactory: ExecPortFactory,
  run: Running,
  { schema, carrier }: Beside,
): Promise<void> {
  const binding = boundRun(system);
  const id = snapshot.effectId;
  const slot = slotOf(self);
  const signal = run.controller.signal;
  const now = (): string => new Date().toISOString();
  const mark = (marker: Omit<EffectMarker, "kind" | "slot" | "effect">): void =>
    binding?.marker?.({ kind: "effect", slot, ...machineOf(self), effect: id, ...marker });
  /** Where the program's stream goes: the feed. With `tail: 0` nothing that the program wrote goes there (ADR-0067). */
  const toFeed = parts.tail > 0 ? mark : undefined;
  const row = binding?.effectRow?.(id);
  /** What the ledger check of a cut at a Handoff found. A restored cut keeps the source its intent
   * row names. */
  let source: HandoffSource | undefined =
    parts.cut && row?.state === "intent" && row.kind === "command" && "handoff" in row ? row.handoff : undefined;
  /** A settled row of an exec. `sandbox` is the row's own on a restore: the Workspace it ran in. */
  const settleIn =
    (sandbox: string | undefined) =>
    (raw: AnyCommandOutput | ExecOutcome | WorktreeOutput): void => {
      if (signal.aborted || self.getSnapshot().status !== "active") return;
      let output = (parts.cut && raw.outcome !== "refused" ? cutOutputOf(raw as ExecOutcome | Unknown) : raw) as
        | AnyCommandOutput
        | WorktreeOutput;
      // A cut's answer is the last line of an exec in the Agents' domain, and a process of that
      // domain can write it (ADR-0076). So the row of a `ready` cut takes its slot, path and branch
      // from what the Orchestrator sent, and only its head from the answer. An answer that names
      // another slot, path or branch is `unknown`: an Agent can cause it, so never `onError`.
      let cutRow = {};
      if (parts.cut && output.outcome === "ready") {
        const asked = cutAskedOf(snapshot.input, source);
        const answer = output as WorktreeReady;
        const fault = asked === undefined ? "it was asked for no Worktree" : cutAnswerFault(answer, asked);
        if (fault !== undefined) {
          output = { outcome: "unknown", reason: `the cut's answer does not agree with its request: ${fault}` };
        } else {
          cutRow = {
            sandbox,
            repo: asked!.slot,
            cut: {
              path: asked!.path,
              branch: asked!.branch,
              head: answer.head,
              ...(parts.cut.expect === "new" ? { expect: "new" as const } : {}),
            },
          };
        }
      }
      binding?.recordEffect?.(id, {
        state: "settled",
        kind: parts.kind,
        slot,
        ...machineOf(self),
        ...(cutRow as object),
        output,
        at: now(),
      });
      mark({ stage: "settled", output });
      self.send({ type: "jr2.effect.settle", output } satisfies Settle);
    };
  const settle = settleIn(undefined);

  if (row?.state === "settled") {
    // Settled before the restart, its transition unsaved: the output is delivered, nothing runs.
    await Promise.resolve();
    if (!signal.aborted && self.getSnapshot().status === "active") {
      self.send({ type: "jr2.effect.settle", output: row.output } satisfies Settle);
    }
    return;
  }
  if (row?.state === "aborted") {
    settle({ outcome: "unknown", reason: "its state exited while it ran; not run again" });
    return;
  }
  if (row?.state === "intent" && row.kind === "command" && "endpoint" in row) {
    // In flight at an Orchestrator restart: re-attach by id, or settle `unknown`. A command never runs
    // again. A cut goes on below, under the same id.
    const port = portFactory(row.endpoint, binding?.harnessPinned?.(row.placement));
    run.kill = () => (parts.cut ? port.kill(id) : port.endCalls(id));
    if (!parts.cut) {
      const end = await followCall(port, id, CALL, undefined, 2 * sandboxOutputBound(parts), signal, toFeed);
      if (signal.aborted) return;
      if (end === "lost" || end === "never-known") {
        settle({
          outcome: "unknown",
          reason: "it was running when the Orchestrator restarted, and the Harness no longer knows it; not run again",
        });
        return;
      }
      settleIn(row.placement)(sandboxOutputOf(parts, schema, end)!);
      void port.endCalls(id).catch(() => {});
      return;
    }
    const first = await readCut(port, id, undefined, parts.tail, signal);
    if (signal.aborted) return;
    if (first !== undefined) {
      const lost = await follow(port, id, first, parts.tail, signal, settleIn(row.placement), true);
      if (!lost) return;
    }
    mark({ stage: "started", text: "sent again: the Harness lost it, and a cut is idempotent" });
  }

  // Fresh: nothing was sent. It runs in the Sandbox of the enclosing Workspace — refused outside one.
  const ambient = ambientHandlesFor(self);
  if (!ambient) {
    throw new Error(
      `command "${slot}" runs in the Sandbox of a Workspace, and its state is not inside a ` +
        `workspace() — invoke it from a Workspace's body (ADR-0067)`,
    );
  }
  const settled = settleIn(ambient.sandbox);
  // A bad Worktree is a word an Agent or a Chart can say, so it is output (ADR-0067), in the form a
  // command that could not start has: exited 127, with the reason in `stderr`. A key that no one
  // wrote is a defect of the Machine: a throw, and `onError`.
  const worktree = (snapshot.input as { worktree?: unknown } | undefined | void)?.worktree;
  if (parts.cut) {
    if (Object.keys(ambient.repos).length === 0) {
      throw new Error(
        `worktree "${slot}" runs under a Workspace with no Repo Slot: ${needsASlot("worktree")} (ADR-0075)`,
      );
    }
    const fault = cutFaultOf(snapshot.input, ambient);
    if (fault !== undefined) {
      settled({ outcome: "refused", reason: fault });
      return;
    }
  } else if (worktree === undefined) {
    if (Object.keys(ambient.repos).length > 0) {
      throw new Error(
        `command "${slot}" runs under a Workspace with Repo Slots (${Object.keys(ambient.repos).join(", ")}) and its ` +
          "input names no `worktree`: say which, a Worktree that a cut gave or `<slot>/default`",
      );
    }
  } else {
    const fault = worktreePathFault(worktree, ambient);
    if (fault !== undefined) {
      settled(notStarted(fault));
      return;
    }
  }
  // A cut at a Handoff: the ledger check (ADR-0080). A restored cut keeps the source its intent row
  // names, so it asks the same source.
  const given = snapshot.input as { path?: string; branch?: string; handoff?: Handoff } | undefined;
  if (parts.cut && given?.handoff !== undefined) {
    if (source === undefined) {
      const checked = handoffSourceOf(given.handoff, {
        rows: binding?.effectRows?.() ?? {},
        chain: enclosingHandlesFor(self),
        run: binding?.runId ?? "",
        path: given.path!,
        ...(given.branch !== undefined ? { branch: given.branch } : {}),
      });
      if ("refused" in checked) {
        settled({ outcome: "refused", reason: checked.refused });
        return;
      }
      source = checked.source;
    }
  }
  const program = parts.cut ? undefined : programOf(slot, parts, snapshot.input, worktree as string | undefined);
  if (program !== undefined && "fault" in program) {
    settled(notStarted(program.fault));
    return;
  }
  const port = portFactory(ambient.endpoint, binding?.harnessPinned?.(ambient.sandbox));
  run.kill = () => (parts.cut ? port.kill(id) : port.endCalls(id));
  // Write-ahead: the intent row is saved, with the snapshot that holds this child, BEFORE the
  // request leaves. A restart after this line re-attaches; before it, nothing was sent.
  binding?.recordEffect?.(id, {
    state: "intent",
    kind: parts.kind,
    slot,
    ...machineOf(self),
    endpoint: ambient.endpoint,
    placement: ambient.sandbox,
    ...(source !== undefined ? { handoff: source } : {}),
    at: now(),
  });
  if (program !== undefined) {
    // One time, whatever comes: a Harness that restarted knows no call, and a start that may have
    // reached it is never sent again. A Harness with no room for its output (429) started nothing, and is asked again.
    mark({ stage: "started", text: argvOf(slot, parts, snapshot.input).join(" ") });
    const start = () => port.startCall(id, CALL, program.call, program.stdin, signal);
    const waits = effectWaits(binding, { self, id, slot });
    signal.addEventListener("abort", () => waits(undefined), { once: true });
    const sent = await startOnce(start, signal, { busy: true, waits });
    if (signal.aborted) return;
    const end = await followCall(port, id, CALL, 0, 2 * sandboxOutputBound(parts), signal, toFeed);
    if (signal.aborted) return;
    if (end !== "lost" && end !== "never-known") {
      settled(sandboxOutputOf(parts, schema, end)!);
      void port.endCalls(id).catch(() => {});
      return;
    }
    const uncertain = end === "never-known" && sent === "uncertain";
    // The start may still be on its way to the Harness that answers now: the mark of a delete keeps it
    // from running there. Best effort — `unknown` either way.
    if (uncertain) void keptWithin(run.kill, parts.timeoutMs).catch(() => {});
    settled({
      outcome: "unknown",
      reason: uncertain
        ? "its start may have reached the Harness, which no longer knows it (it restarted); not run again"
        : end === "lost"
          ? "the Harness lost it while it ran (it restarted); not run again"
          : "the Harness lost it after it started (it restarted); not run again",
    });
    return;
  }
  const req: ExecRequest = {
    argv: [...(parts.argv as string[]), cutRequestOf(id, snapshot.input, parts, ambient, source)],
    cwd: WORK_ROOT,
    // The cut is a step of the Harness (ADR-0075, ADR-0076). Only `worktree()` marks it: the
    // `cut` of its parts, never a field of the Effect's input.
    step: "cut",
    timeoutMs: parts.timeoutMs,
    tail: parts.tail,
  };
  /** The transport's seam (ADR-0080): the files of the Handoff reach the child's Harness, under
   * this Effect's id, before the cut starts. What the parent's files cause is `refused`; a source
   * that does not answer is `unknown`. A carrier that throws is `unknown` too, never the invoke's
   * error: an Agent's files can cause it. False: the cut settled, and nothing starts. */
  const carry = async (): Promise<boolean> => {
    if (source === undefined || carrier === undefined) return true;
    // The source must still run: the Workspace of the row, which encloses this one. Its Harness is
    // asked where it runs now. A source that does not run is `unknown`, as a source that does not
    // answer is.
    const from = enclosingHandlesFor(self)
      .slice(1)
      .find((handles) => handles.sandbox === source!.sandbox);
    if (from === undefined) {
      settled({
        outcome: "unknown",
        reason: `the files of the Handoff were not carried: the Workspace ${source.sandbox} that made it is not running`,
      });
      return false;
    }
    let carried: Awaited<ReturnType<HandoffCarrier>>;
    try {
      carried = await carrier({
        effect: id,
        source,
        from: { endpoint: from.endpoint, sandbox: from.sandbox },
        target: { endpoint: ambient.endpoint, sandbox: ambient.sandbox },
        pinned: (sandbox) => binding?.harnessPinned?.(sandbox),
        signal,
      });
    } catch (err) {
      if (signal.aborted) return false;
      carried = { outcome: "unknown", reason: `the files of the Handoff were not carried: ${(err as Error).message}` };
    }
    if (signal.aborted) return false;
    if (carried.outcome === "refused" || carried.outcome === "unknown") {
      // The child may hold files of this carry: it can end after the child renamed them into place
      // and before its answer came. A kill of this id settles the id in the child's Harness, which
      // then removes them (ADR-0080), and keeps a start of the id from running. Best effort.
      void keptWithin(() => port.kill(id), parts.timeoutMs).catch(() => {});
      settled({ outcome: carried.outcome, reason: carried.reason });
      return false;
    }
    if (carried.outcome === "started") {
      mark({ stage: "started", text: "the child's Harness holds this cut's exec already: no files were carried" });
    }
    return true;
  };
  mark({ stage: "started", text: req.argv.join(" ") });
  // A cut goes out again: it is idempotent. A cut at a Handoff gets its files again on each pass: a
  // Harness that restarted may not hold them.
  const passes = RESENDS + 1;
  for (let pass = 1; pass <= passes; pass++) {
    if (!(await carry())) return;
    const sent = await startOnce(() => port.start(id, req, signal), signal);
    if (signal.aborted) return;
    const first = await readCut(port, id, 0, parts.tail, signal);
    if (signal.aborted) return;
    const last = pass === passes;
    if (first === undefined) {
      if (!last) {
        mark({ stage: "started", text: "sent again: the Harness restarted, and a cut is idempotent" });
        continue;
      }
      settled({
        outcome: "unknown",
        reason:
          sent === "uncertain"
            ? "its start may have reached the Harness, which no longer knows it (it restarted); not run again"
            : "the Harness lost it after it started (it restarted); not run again",
      });
      return;
    }
    const lost = await follow(port, id, first, parts.tail, signal, settled, !last);
    if (!lost) return;
    mark({ stage: "started", text: "sent again: the Harness lost it, and a cut is idempotent" });
  }
}

/** A `command` has one program: call 1 of its exec. */
const CALL = 1;

/** The call of a command in the Sandbox for one run, or why it cannot start: a word that an Agent or a
 * Chart can say, so it is output (ADR-0067). */
function programOf(
  slot: string,
  parts: CommandParts,
  input: unknown,
  worktree: string | undefined,
): { call: ExecCall; stdin: Uint8Array } | { fault: string } {
  // A command in the Sandbox has no `files`, so each entry and each variable is a string.
  const argv = argvOf(slot, parts, input) as string[];
  const fault = argvFault(argv);
  if (fault !== undefined) return { fault };
  const call: ExecCall = {
    call: "program",
    ...(worktree !== undefined ? { worktree } : {}),
    argv,
    ...(parts.env ? { env: parts.env as Record<string, string> } : {}),
    ...(parts.stdin !== undefined ? { stdin: true } : {}),
    timeoutMs: parts.timeoutMs,
    maxOutput: sandboxOutputBound(parts),
  };
  const stdin = Buffer.from(parts.stdin ?? "");
  const size = Buffer.byteLength(JSON.stringify(call));
  if (size > MAX_EXEC_HEAD_BYTES)
    return { fault: `the request is ${size} bytes, over the bound of ${MAX_EXEC_HEAD_BYTES}` };
  if (stdin.length > MAX_EXEC_OUTPUT_BYTES)
    return { fault: `stdin is over the bound of ${MAX_EXEC_OUTPUT_BYTES} bytes` };
  return { call, stdin };
}

/** A read of the exec of a cut. It has no stream: what jr2's own program writes is for jr2, so it does not go to the feed
 * (ADR-0067). An answer that the exec cannot have ends the cut: jr2 cannot tell how it ended. */
type CutRead = Pick<ExecRead, "state" | "next"> & { output?: ExecOutcome | Unknown };

async function readCut(
  port: ExecPort,
  id: string,
  offset: number | undefined,
  tail: number,
  signal: AbortSignal,
): Promise<CutRead | undefined> {
  try {
    return await retrying(() => port.read(id, offset, tail, signal), signal);
  } catch (err) {
    if (!(err instanceof ExecMalformed)) throw err;
    return { state: "settled", next: offset ?? 0, output: { outcome: "unknown", reason: err.message } };
  }
}

/** Read the exec of a cut to its end: its output goes to the Machine. With `again`, a Harness that lost it settles
 * nothing: the answer is true, and the caller sends it. */
async function follow(
  port: ExecPort,
  id: string,
  first: CutRead,
  tail: number,
  signal: AbortSignal,
  settle: (output: ExecOutcome | Unknown) => void,
  again = false,
): Promise<boolean> {
  let read: CutRead | undefined = first;
  for (;;) {
    if (read === undefined) {
      if (again) return true;
      settle({ outcome: "unknown", reason: "the Harness lost it while it ran (it restarted); not run again" });
      return false;
    }
    if (read.state === "settled" && read.output) {
      settle(read.output);
      void port.forget(id).catch(() => {});
      return false;
    }
    const offset: number = read.next;
    read = await readCut(port, id, offset, tail, signal);
    if (signal.aborted) return false;
  }
}

/**
 * The state that invoked this Effect exited (D1) — or the host is parking the run. Parking leaves
 * the exec running for the restore to re-attach. An exit kills it and records the abort, "outcome
 * unknown", on the ledger and the feed; the Machine never hears it.
 */
function stopped(self: AnyActorRef, system: AnyActorSystem, effectId: string, parts: CommandParts): void {
  const run = running.get(self);
  running.delete(self);
  run?.controller.abort();
  const binding = boundRun(system);
  if (binding?.hostStopping) return;
  const row = binding?.effectRow?.(effectId);
  if (row?.state !== "intent" || row.kind !== "command") return;
  if (run?.kill) {
    void keptWithin(run.kill, run.timeoutMs).then((kept) => {
      if (kept) return programsGone(binding, effectId);
      binding?.marker?.({
        kind: "effect",
        slot: row.slot,
        ...machineOf(self),
        effect: effectId,
        stage: "aborted",
        text: "the kill did not reach its Harness; it may run until its timeout",
      });
    });
  }
  // Written now, saved with the transition that stopped it — never inside it: a save mid-transition
  // reads the Machine before its route. A cancel's final save carries it.
  const { kind, slot } = row;
  const left: ProgramsLeft | undefined =
    "endpoint" in row
      ? {
          in: "sandbox",
          endpoint: row.endpoint,
          placement: row.placement,
          exec: effectId,
          ...(parts.cut ? { cut: true } : {}),
        }
      : undefined;
  const at = new Date().toISOString();
  const aborted: EffectRow = { state: "aborted", kind, slot, ...(left !== undefined ? { left } : {}), at };
  binding?.recordEffect?.(effectId, aborted, "with-transition");
  binding?.marker?.({
    kind: "effect",
    slot: row.slot,
    ...machineOf(self),
    effect: effectId,
    stage: "aborted",
    text: "its state exited while it ran: stopped; outcome unknown",
  });
}

/**
 * The unbound logic of a command with Open parts (ADR-0054) — its argv, an Open secret,
 * or both. `rebuild` calls this constructor again, whole, with the bound parts; a binding that
 * names one of two Open parts gives a command still Open in the other.
 */
function openCommandOf(
  parts: CommandParts | OpenCommandParts,
  rebuild: (binding: EffectBinding) => EffectLogic<unknown, unknown>,
): EffectLogic<any, any> {
  const opened = openPartsOf(parts);
  return openEffectLogic(parts, opened, (binding) => {
    if (binding.url !== undefined || (binding.argv !== undefined && !opened.includes("argv"))) {
      throw new Error(
        `a command's Open parts here are its ${opened.join(" and ")} — bind it with ${effectBindingShape(opened)}`,
      );
    }
    return rebuild(binding);
  });
}

/** A command's options with the binding's secret named in `secrets`, where `secret(open)` stood. */
function bindCommand(binding: EffectBinding, options: CommandOptions): CommandOptions {
  if (binding.secret === undefined || options.secrets === undefined) return options;
  return { ...options, secrets: bindOpenSecretIn(options.secrets, binding.secret) };
}

/**
 * Make a `command` Effect: an actor slot that runs one program when a state invokes it. Put it
 * under `actors` and invoke it by its key: `actors: { tests: command(["node", "--test"]) }`, then
 * `invoke: { src: "tests", onDone: … }`.
 *
 * `argv` is a list, never shell text: each entry is one argument. An `arg("name")` entry is filled
 * from the invoke's `input` (`input: { name: "…" }`), as one argument whatever its text. A
 * `fileAt("name")` entry is the full path of a file of `files`. To use a shell, write it: `["sh",
 * "-c", "…"]`.
 *
 * What the command names decides where it runs:
 * - With no secret, no `pin` and no `files`, it runs in the enclosing Workspace's Sandbox, beside the
 *   Agent. It runs in the Worktree that `worktree` of the invoke's input names, or in `/work` in a
 *   Workspace with no Repo Slot. The Agent's Working tools also run there.
 * - With `secrets`, `pin: true` or `files`, it runs in a Command pod of that Workspace, which the
 *   Effector of its Custodian drives. What the pod holds:
 *   - with `pin: true`, a clean clone of the commit that the invoke's `input.sha` names, and the
 *     `files` beside it
 *   - with `files` and no `pin`, only the files
 *   - with `secrets` alone, a clone of the tip of the Worktree's branch when the command starts
 *   - with `worktree: false`, an empty folder, and the text files of `files` if it has some.
 *
 * `env` has plain variables, and `secrets` has the Effect secrets. A program in a Command pod gets
 * those variables, `PATH`, `HOME` and `TMPDIR`, and nothing else. The output says `dirty: true` when
 * the Worktree held edits that a clone does not have.
 *
 * Every outcome is output for `onDone`, never an error: `exited` with its `code`, `timeout`, `killed`
 * with its `signal`, and `unknown` when jr2 cannot know what happened. {@link CommandOutput} tells
 * each one. `ok` is true for exit code 0. `stdout` and `stderr` are the end of each stream. With an
 * `output` schema, a good output has the parsed `value` in place of `stdout`, or it is `invalid`.
 *
 * A command starts at most one time. After an Orchestrator restart, jr2 attaches to it again, or
 * settles `unknown` when nothing holds it. Only a command that you marked `idempotent: true` starts
 * again, in a new Command pod.
 *
 * When the state exits, the command stops: jr2 kills its process group. `onError` is only for a
 * Machine or config defect.
 *
 * It refuses, when you call it:
 * - an empty `argv`, or an empty `argv[0]`: `command(argv): argv is a non-empty list — each entry one
 *   argument, never shell text`
 * - an entry that is not a string, `arg()` or `fileAt()`: `command(argv): an argv entry is a string,
 *   arg("name") or fileAt("name"), got <entry>`
 * - `fileAt()` as `argv[0]`, and a `fileAt()` that names no `to` of `files`
 * - a secret or an `arg()` in `env`, and a name that is in `env` and in `secrets`
 * - a `to` that is not a relative path or that two files have, a `sha256` that is not 64 lowercase hex
 *   characters, and more than 64 files
 * - options that do not go together: each field of {@link CommandOptions} tells its own.
 *
 * And when it starts:
 * - outside a `workspace()`: `command "<slot>" runs in the Sandbox of a Workspace, and its state is
 *   not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`. A command for a Command
 *   pod names the Effector in place of the Sandbox
 * - no `worktree` under Repo Slots: `` command "<slot>" runs under a Workspace with Repo Slots
 *   (<slots>) and its input names no `worktree` ``, and what to name
 * - an `arg()` with no string in `input`: `command "<slot>": argv slot <<name>> has no string
 *   value in its input (got <type>) — map it in the invoke's input`. The angle brackets around the
 *   arg's name are in the text: `argv slot <file>`. `<type>` is `nothing` when `input` has no such
 *   field, or the type of its value, such as `number`
 * - `pin: true` and an `input.sha` that is not a full commit id
 * - in a Workspace with no Repo Slot, a command that runs on a commit: `command "<slot>" runs under a
 *   Workspace with no Repo Slot`, and the fix. `jr2 up` refuses it first, with the same reason. A
 *   command with `secrets` and `worktree: false`, and one with `files` and no `pin`, run there.
 *
 * What the input can get wrong is an output, `exited` 127 with the reason in `stderr`: a `worktree`
 * that is not there or, for a Command pod, that no cut made; a detached Worktree when the command runs
 * on a commit; a `from` path that leaves the Worktree; and a `sha256` of the input that is missing or
 * is not the one of the file.
 *
 * @param argv - The program and its arguments: strings, `arg("name")` and `fileAt("name")` entries.
 *   Or `open`, in a Machine that you publish as a package, for the Instance that registers it to bind
 *   with `customize()`.
 * @param options - Optional. Each field of {@link CommandOptions} tells what it does and what it
 *   refuses.
 * @returns The actor logic of the Effect's slot. Its output is a {@link CommandOutput}. With an
 *   `output` schema, it is a {@link ParsedCommandOutput}.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import {
 *   arg,
 *   command,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   passed,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * const runInput = z.object({ branch: z.string() });
 * type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;
 *
 * const testTree = (context: BodyInput) => `${context.workspace.repos.app}/test` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { input: BodyInput; context: BodyInput },
 *   actors: {
 *     cut: worktree(),
 *     tests: command(["node", "--test", arg("file")], { timeout: "5m" }),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "check",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: testTree(context), branch: context.branch }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "testing" }, { target: "notCut" }],
 *       },
 *     },
 *     testing: {
 *       invoke: {
 *         src: "tests",
 *         input: ({ context }) => ({ file: "test/greet.test.js", worktree: testTree(context) }),
 *         onDone: [
 *           {
 *             guard: ({ event }) => passed(event.output),
 *             target: "passed",
 *           },
 *           { target: "failed" },
 *         ],
 *       },
 *     },
 *     passed: { type: "final" },
 *     // Not final states: each one fails the run, and the run ends `failed`.
 *     failed: { invoke: { src: "fail", input: { reason: "the test did not pass" } } },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   input: runInput,
 *   repos: { app: "https://github.com/you/app.git" },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 */
export function command<
  const A extends readonly [string | Arg, ...(string | Arg | FileAt)[]],
  const Opt extends CommandOptions = {},
>(
  argv: A,
  options?: Opt & RefusedCommandOptions<Opt>,
): EffectLogic<CommandInput<A, Opt>, CommandOutputOf<Opt>, OpenOf<SecretsOpenParts<Opt>>>;

/**
 * Make a `command` Effect whose argv is Open: `command(open, options)`, in a Machine that you
 * publish as a package. The Instance that registers the Machine binds the argv one time:
 * `customize(machine, { effects: { <slot>: { argv } } })`. {@link command} tells the rest, and
 * what it refuses.
 *
 * @param argv - `open`.
 * @param options - Optional. The same options as for a written argv.
 * @returns The actor logic of the Effect's slot. Its output is a {@link CommandOutput}. With an
 *   `output` schema, it is a {@link ParsedCommandOutput}.
 *
 * @see docs/guides/bind-open-parts.md
 * @see docs/reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md
 */
export function command<const Opt extends CommandOptions = {}>(
  argv: typeof open,
  options?: Opt & RefusedCommandOptions<Opt>,
): EffectLogic<OpenCommandInput<Opt>, CommandOutputOf<Opt>, OpenEffect<"argv" | SecretsOpenParts<Opt>>>;
export function command(
  argv: Argv | typeof open,
  options: CommandOptions = {},
  // The implementation of the overloads above: each one states the input type.
): EffectLogic<any, any> {
  // THE authoring surface for a `command` Effect (ADR-0067). `argv` is never shell text — an
  // `arg("x")` entry is ONE argument, filled from the invoke's input — and `sh -c` is the author's
  // explicit choice. Bound to the real exec port here; `commandWith` above is the seam the
  // unit tests share.
  //
  // An Open argv (ADR-0054) is the composer's to bind with `customize()`; see open-effect.ts.
  return commandWith(
    (endpoint, pinned) => createExecPort({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
    argv as readonly [string],
    options,
  );
}
