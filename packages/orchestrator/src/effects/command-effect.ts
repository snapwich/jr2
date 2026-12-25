// The `command` Effect (ADR-0067): an actor slot that runs one program in the Workspace's Sandbox,
// through the Harness's `/exec/:id`. A `command` that names a secret runs in a Command pod
// (`credentialedCommandWith`, sandbox-effect.ts), and `worktree()` is a `command` that jr2 writes
// (worktree.ts). effect.ts states what makes an Effect safe to restart.
//
// The port factory is the dependency, as for `agentActorWith`: `commandWith(() => fake, argv)` is
// the seam, and `command()` binds it to the real wire client.

import {
  worktreePathFault,
  needsASlot,
  type Arg,
  type EffectLogic,
  type CommandOutput,
  type Duration,
  type CommandParts,
  type OpenCommandParts,
  type EffectSnapshot,
  type Unknown,
  type EffectMarker,
  type EffectRow,
} from "./effect.ts";
import { ExecRefused, ExecNotSent, type ExecPort, type ExecPortFactory } from "../turns/exec-port.ts";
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
import type { AnyWorktreePath, WorktreeOutput, WorktreeReady } from "./worktree.ts";
import { sandboxEffectorPort, commandEnvParts, credentialedCommandWith, type CommandEnv } from "./sandbox-effect.ts";
import { bindOpenSecretIn, type OpenSecretIn } from "./http-parts.ts";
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
import type { ExecRequest, ExecRead } from "@jr2/agent-protocol/wire";

// --- The input and the options -------------------------------------------------------------------

type Settle = { type: "jr2.effect.settle"; output: unknown };
type Fault = { type: "jr2.effect.error"; error: unknown };

/** @internal */
type ArgNames<A extends readonly unknown[]> = A[number] extends infer E ? (E extends Arg<infer N> ? N : never) : never;
/** A command's input: one string per argv slot, and with `pin` the approved commit (`{ sha }`);
 * none when there is neither. */
export type CommandInput<A extends readonly unknown[], P = false, Opt = unknown> = [
  ArgNames<A> | ([P] extends [true] ? "sha" : never),
] extends [never]
  ? (WorktreeKey<Opt> & NotWorktreeKeys) | ([Opt] extends [{ readonly env: object }] ? never : void)
  : { [K in ArgNames<A> | ([P] extends [true] ? "sha" : never)]: string } & WorktreeKey<Opt> &
      Omit<NotWorktreeKeys, ArgNames<A>>;

// A command takes its Worktree in the invoke's input. `jr2Setup` makes the key required under a body with Repo Slots, and drops it under a body with
// none. A credentialed command runs against one commit of a Worktree, so there it is always required.
/** @internal */
export type WorktreeKey<Opt> = [Opt] extends [{ readonly env: object }]
  ? { worktree: AnyWorktreePath }
  : { worktree?: AnyWorktreePath };

/** The keys of a Turn and a cut, refused by name on an Effect's input: a mapper's excess key is no
 * compile error, and the Worktree would be lost.
 * @internal */
export type NotWorktreeKeys = { cwd?: never; path?: never; branch?: never };

// An Open argv's slots are the composer's (ADR-0054), so any key is one string — what the
// package's invoke hands it, read by the argv the composer binds (`argvOf`).
/** The input of a `command(open)`: a string for each `arg()` of the argv that the Instance binds,
 * and with `pin`, the commit (`{ sha }`). The compiler cannot check the names. When the input has
 * no string for an `arg()`, the Effect fails when it starts. */
export type OpenCommandInput<P = false, Opt = unknown> = Readonly<Record<string, string>> &
  ([P] extends [true] ? { sha: string } : unknown) &
  WorktreeKey<Opt>;

/** The options of `command()`: the Repo Slot it runs in, how long it can run, how much of its
 * output it keeps, its Effect secrets, and the commit it runs against. */
export type CommandOptions = {
  /**
   * How long the command can run: a number and a unit, such as `"90s"`, `"10m"` or `"1h"`.
   * Default `"10m"`. When the time ends, jr2 kills the process group, and the output is
   * `timeout`. It refuses a value that is not a positive duration: `command: timeout "<timeout>"
   * is not a positive duration (like "90s", "10m", "1h")`.
   */
  timeout?: Duration;
  /**
   * The number of characters that `tail` keeps from the end of what the command wrote. Default
   * 4096. A credentialed command keeps at most 65536.
   *
   * `0` keeps no tail: the output says how the command ended, with its exit code, and nothing of
   * what it wrote. Set it on a credentialed command whose argv runs a file of the commit, such as
   * `npm publish`, `make release` or a deploy script of the repository. The Agent writes that commit, so the
   * file can write a secret of `env` in a form that no scrub finds, and the tail gives it to your
   * Machine and to each Agent that your Machine gives the output to (ADR-0068).
   */
  tail?: number;
  // Naming a secret is the placement (ADR-0067, ADR-0068): there is no placement key.
  /**
   * The environment variables of the command, each an Effect secret. `secret("x")` gives the
   * value, and `secret("x").path` gives the path of a file that holds the value. When `env` names
   * one, the command runs in a Command pod against one commit, not in the Worktree that the Agent
   * changes. Without `env`, it runs in the Sandbox, beside the Agent.
   *
   * It refuses a name that is not a variable name, and `PATH`, `HOME` and `TMPDIR`: ``command(argv,
   * { env }): "<name>" is not a variable the author sets — PATH, HOME and TMPDIR are the
   * Effector's (ADR-0067)``.
   */
  env?: CommandEnv;
  /**
   * Only for a command whose `env` names an Effect secret. `true`: the input of the Effect names
   * the commit to run against (`{ sha }`, a full commit id, for example one that a Gate approved).
   * Default: the tip of the Agent's branch when the Effect starts.
   *
   * It refuses `pin: true` on a command that names no Effect secret: ``command(argv, { pin: true
   * }) names no secret in its env: `pin` chooses the commit a credentialed command runs against in
   * a Command pod, and a command that names no secret runs in the live Worktree (ADR-0067)
   * — name its secret, command(argv, { env: { NAME: secret("x") }, pin: true }), or drop `pin` ``.
   *
   * When it starts, it refuses an input `sha` that is not a full commit id: `command "<slot>"
   * (pin): its input's sha is not a full commit id`.
   */
  pin?: boolean;
};

/** The Open part a command's options state (ADR-0054): its secret, when its env holds
 * `secret(open)` or its `.path`.
 *
 * @internal
 */
export type EnvOpenParts<Opt> = Opt extends { readonly env: infer E }
  ? OpenSecretIn<E extends Readonly<Record<string, infer V>> ? V : never>
  : never;

// --- The actor logic -----------------------------------------------------------------------------

/** The work root of a Sandbox pod (ADR-0004): where a command runs in a Workspace with no Repo Slot. */
const WORK_ROOT = "/work";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_TAIL = 4096;
/** How long a re-asked request waits, at most, after a transport failure. */
const RETRY_MAX_MS = 10_000;

/** The running side of one live Effect actor — what its stop reads. `timeoutMs`: how long its stop
 * keeps sending the kill — past it the Harness's own timer has ended the group. */
type Running = { controller: AbortController; port?: ExecPort; started: boolean; timeoutMs: number };
const running = new WeakMap<AnyActorRef, Running>();

/**
 * A `command` Effect's slot logic over an injected port factory — the seam `command()` and the
 * unit tests share. `argv` is never shell text: an `arg("x")` entry is ONE argument, filled from
 * the input's `x`.
 */
export function commandWith<const Opt extends CommandOptions = CommandOptions>(
  portFactory: ExecPortFactory,
  argv: typeof open,
  options?: Opt,
  effectorPorts?: EffectorPortFactory,
): EffectLogic<OpenCommandInput<Opt["pin"], Opt>, CommandOutput> & OpenEffect<"argv" | EnvOpenParts<Opt>>;
export function commandWith<
  const A extends readonly (string | Arg)[],
  const Opt extends CommandOptions = CommandOptions,
>(
  portFactory: ExecPortFactory,
  argv: A,
  options?: Opt,
  effectorPorts?: EffectorPortFactory,
  cut?: CommandParts["cut"],
  carrier?: HandoffCarrier,
): EffectLogic<CommandInput<A, Opt["pin"], Opt>, CommandOutput> & OpenOf<EnvOpenParts<Opt>>;
export function commandWith(
  portFactory: ExecPortFactory,
  argv: readonly (string | Arg)[] | typeof open,
  options: CommandOptions = {},
  effectorPorts: EffectorPortFactory = sandboxEffectorPort,
  // `worktree()` alone passes this: an author's command is at most once.
  cut?: CommandParts["cut"],
  // `worktree()` alone: what carries a Handoff's files (ADR-0080).
  carrier?: HandoffCarrier,
  // The implementation of the overloads above: each one states the input type.
): EffectLogic<any, CommandOutput> {
  if (argv === open) {
    // An Open argv (ADR-0054): the options are checked now, by the same constructor a bound one
    // goes through — a probe argv takes the composer's place — and the unbound logic carries the
    // parts with the sentinel in the argv's place. Binding calls this constructor again, whole.
    const probe = commandWith(portFactory, ["<open>"], options, effectorPorts);
    const parts: OpenCommandParts = { ...(probe.effect as CommandParts), argv: open };
    return openCommandOf(parts, (binding) => {
      const bound = bindCommand(binding, options);
      return commandWith(portFactory, (binding.argv ?? open) as readonly (string | Arg)[], bound, effectorPorts);
    });
  }
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error("command(argv): argv is a non-empty list — each entry one argument, never shell text");
  }
  for (const a of argv) {
    if (typeof a !== "string" && !(typeof a === "object" && a !== null && typeof (a as Arg).arg === "string")) {
      throw new Error(`command(argv): an argv entry is a string or arg("name"), got ${JSON.stringify(a)}`);
    }
  }
  const parts: CommandParts = {
    kind: "command",
    argv: [...argv],
    timeoutMs: options.timeout === undefined ? DEFAULT_TIMEOUT_MS : parseDuration(options.timeout),
    tail: options.tail ?? DEFAULT_TAIL,
    ...(options.env !== undefined && Object.keys(options.env).length > 0 ? commandEnvParts(options.env) : {}),
    ...(options.pin === true ? { pin: true as const } : {}),
    ...(cut !== undefined ? { cut, idempotent: true as const } : {}),
  };
  if (parts.pin && (parts.secrets?.length ?? 0) === 0 && !parts.openSecret) {
    // A command that names no secret runs in the Sandbox, in the live Worktree: there
    // is no pinned checkout for `pin` to choose (ADR-0067).
    throw new Error(
      "command(argv, { pin: true }) names no secret in its env: `pin` chooses the commit a credentialed command " +
        "runs against in a Command pod, and a command that names no secret runs in the live Worktree " +
        '(ADR-0067) — name its secret, command(argv, { env: { NAME: secret("x") }, pin: true }), or drop `pin`',
    );
  }
  if (parts.openSecret) {
    // An Open secret in its env (ADR-0054): a credentialed command whose secret the composer names.
    return openCommandOf(parts, (binding) => {
      const bound = bindCommand(binding, options);
      return commandWith(portFactory, argv, bound, effectorPorts);
    });
  }
  if ((parts.secrets?.length ?? 0) > 0) {
    // Naming a secret is the placement (ADR-0067): a Command pod runs it.
    return credentialedCommandWith(
      effectorPorts,
      parts,
      (input, slot) => argvOf(slot, parts, input),
      parts.pin === true,
    ) as unknown as EffectLogic<unknown, CommandOutput>;
  }
  type I = unknown;
  type O = CommandOutput | WorktreeOutput;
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
        stopped(self, system, snapshot.effectId);
        return { ...snapshot, status: "stopped", input: undefined };
      }
      return snapshot;
    },
    start: (snapshot, { self, system }) => {
      if (snapshot.status !== "active") return;
      const run: Running = { controller: new AbortController(), started: false, timeoutMs: parts.timeoutMs };
      running.set(self, run);
      void drive(self, system, snapshot, parts, portFactory, run, carrier).catch((error: unknown) => {
        if (run.controller.signal.aborted) return;
        if (self.getSnapshot().status === "active") self.send({ type: "jr2.effect.error", error } as Fault);
      });
    },
    getPersistedSnapshot: (snapshot) => snapshot,
  };
  return Object.assign(logic, { effect: parts }) as unknown as EffectLogic<any, CommandOutput>;
}

/** The slot's name as its parent invoked it — what the ledger and the feed call the Effect. */
const slotOf = (self: AnyActorRef): string => (typeof self.src === "string" ? self.src : self.id);

/** How many times a marked Effect goes out again after a Harness that lost it. Bounded, so that a
 * Harness in a crash loop ends the wait: the Effect settles `unknown`, and the Machine routes. */
const RESENDS = 3;

/** What a cut's program answers: its last line. Anything else is a cut that did not end. */
function cutOutputOf(raw: CommandOutput): WorktreeOutput {
  if (raw.outcome === "unknown") return raw as Unknown;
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
  carrier?: HandoffCarrier,
): Promise<void> {
  const binding = boundRun(system);
  const id = snapshot.effectId;
  const slot = slotOf(self);
  const signal = run.controller.signal;
  const now = (): string => new Date().toISOString();
  const mark = (marker: Omit<EffectMarker, "kind" | "slot" | "effect">): void =>
    binding?.marker?.({ kind: "effect", slot, effect: id, ...marker });
  const row = binding?.effectRow?.(id);
  /** What the ledger check of a cut at a Handoff found. A restored cut keeps the source its intent
   * row names. */
  let source: HandoffSource | undefined =
    parts.cut && row?.state === "intent" && row.kind === "command" && "handoff" in row ? row.handoff : undefined;
  /** A settled row of an exec. `sandbox` is the row's own on a restore: the Workspace it ran in. */
  const settleIn =
    (sandbox: string | undefined) =>
    (raw: CommandOutput | WorktreeOutput): void => {
      if (signal.aborted || self.getSnapshot().status !== "active") return;
      let output = parts.cut && raw.outcome !== "refused" ? cutOutputOf(raw as CommandOutput) : raw;
      // A cut's answer is the last line of an exec in the Agents' domain, and a process of that
      // domain can write it (ADR-0076). So the row of a `ready` cut takes its slot, path and branch
      // from what the Orchestrator sent, and only its head from the answer. An answer that names
      // another slot, path or branch is `unknown`: an Agent can cause it, so never `onError`.
      let cutRow = {};
      if (parts.cut && output.outcome === "ready") {
        const asked = cutAskedOf(snapshot.input, source);
        const fault = asked === undefined ? "it was asked for no Worktree" : cutAnswerFault(output, asked);
        if (fault !== undefined) {
          output = { outcome: "unknown", reason: `the cut's answer does not agree with its request: ${fault}` };
        } else {
          cutRow = {
            sandbox,
            repo: asked!.slot,
            cut: {
              path: asked!.path,
              branch: asked!.branch,
              head: output.head,
              ...(parts.cut.expect === "new" ? { expect: "new" as const } : {}),
            },
          };
        }
      }
      binding?.recordEffect?.(id, {
        state: "settled",
        kind: parts.kind,
        slot,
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
    // In flight at an Orchestrator restart: re-attach by id, or settle `unknown`. Never run again,
    // unless the kit marked it: a cut goes on below, under the same id.
    const port = portFactory(row.endpoint, binding?.harnessPinned?.(row.placement));
    run.port = port;
    run.started = true;
    const first = await retrying(() => port.read(id, undefined, signal), signal);
    if (signal.aborted) return;
    if (first === undefined && !parts.idempotent) {
      const output: Unknown = {
        outcome: "unknown",
        reason: "it was running when the Orchestrator restarted, and the Harness no longer knows it; not run again",
      };
      settle(output);
      return;
    }
    if (first !== undefined) {
      const lost = await follow(port, id, first, signal, mark, settleIn(row.placement), parts.idempotent === true);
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
  // command that could not start has: exited 127, with the reason in the tail. A key that no one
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
      settled({ outcome: "exited", code: 127, tail: `jr2: ${fault}; nothing ran\n` });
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
  const req: ExecRequest = {
    argv: parts.cut
      ? [...(parts.argv as string[]), cutRequestOf(id, snapshot.input, parts, ambient, source)]
      : argvOf(slot, parts, snapshot.input),
    // Named, never left to the Harness: a spawn with no cwd runs in the image's own WORKDIR.
    cwd: parts.cut ? WORK_ROOT : ((worktree as string | undefined) ?? WORK_ROOT),
    ...(!parts.cut && worktree !== undefined ? { root: true as const } : {}),
    // The cut is a step of the Harness (ADR-0075, ADR-0076). Only `worktree()` marks it: the
    // `cut` of its parts, never a field of the Effect's input.
    ...(parts.cut ? { step: "cut" as const } : {}),
    timeoutMs: parts.timeoutMs,
    tail: parts.tail,
  };
  const port = portFactory(ambient.endpoint, binding?.harnessPinned?.(ambient.sandbox));
  run.port = port;
  // Write-ahead: the intent row is saved, with the snapshot that holds this child, BEFORE the
  // request leaves. A restart after this line re-attaches; before it, nothing was sent.
  binding?.recordEffect?.(id, {
    state: "intent",
    kind: parts.kind,
    slot,
    endpoint: ambient.endpoint,
    placement: ambient.sandbox,
    ...(source !== undefined ? { handoff: source } : {}),
    at: now(),
  });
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
      void killUntilKept(port, id, parts.timeoutMs).catch(() => {});
      settled({ outcome: carried.outcome, reason: carried.reason });
      return false;
    }
    if (carried.outcome === "started") {
      mark({ stage: "started", text: "the child's Harness holds this cut's exec already: no files were carried" });
    }
    return true;
  };
  run.started = true;
  mark({ stage: "started", text: req.argv.join(" ") });
  // One pass for every Effect but the kit's cut: a Harness that restarted knows no id, and a start
  // that may have reached it is never sent again. A cut goes out again: it is idempotent. A cut at a
  // Handoff gets its files again on each pass: a Harness that restarted may not hold them.
  const passes = parts.idempotent ? RESENDS + 1 : 1;
  for (let pass = 1; pass <= passes; pass++) {
    if (!(await carry())) return;
    const sent = await startOnce(port, id, req, signal);
    if (signal.aborted) return;
    const first = await retrying(() => port.read(id, 0, signal), signal);
    if (signal.aborted) return;
    const last = pass === passes;
    if (first === undefined) {
      if (!last) {
        mark({ stage: "started", text: "sent again: the Harness restarted, and a cut is idempotent" });
        continue;
      }
      if (sent === "uncertain" && !parts.idempotent) {
        // The start may still be on its way to the Harness that answers now: a kill keeps it from
        // running there (exec.ts keeps an unknown id killed). Best effort — `unknown` either way.
        void killUntilKept(port, id, parts.timeoutMs).catch(() => {});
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
    const lost = await follow(port, id, first, signal, mark, settled, !last);
    if (!lost) return;
    mark({ stage: "started", text: "sent again: the Harness lost it, and a cut is idempotent" });
  }
}

/**
 * Send the start ONCE where it may have reached the Harness. The Harness runs one id once only
 * inside one process: a start that reached a Harness which then restarted, sent again, would run
 * the command a second time in the new one. So a start is sent again only when it certainly never
 * left (`ExecNotSent`: the connection was refused, the name did not resolve). Any other failure is
 * `uncertain`, and the caller reads by id: found, it follows; unknown, it settles `unknown`.
 */
async function startOnce(
  port: ExecPort,
  id: string,
  req: ExecRequest,
  signal: AbortSignal,
): Promise<"sent" | "uncertain"> {
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      await port.start(id, req, signal);
      return "sent";
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof ExecRefused) throw err;
      if (!(err instanceof ExecNotSent)) return "uncertain";
      await new Promise((resolve) => setTimeout(resolve, wait / 2 + Math.random() * (wait / 2)));
      if (signal.aborted) throw err;
    }
  }
}

/** Read the exec to its end: each chunk of stream to the feed, the output to the Machine. With
 * `again`, a Harness that lost it settles nothing: the answer is true, and the caller sends it. */
async function follow(
  port: ExecPort,
  id: string,
  first: ExecRead,
  signal: AbortSignal,
  mark: (marker: Omit<EffectMarker, "kind" | "slot" | "effect">) => void,
  settle: (output: CommandOutput) => void,
  again = false,
): Promise<boolean> {
  let read: ExecRead | undefined = first;
  for (;;) {
    if (read === undefined) {
      if (again) return true;
      settle({ outcome: "unknown", reason: "the Harness lost it while it ran (it restarted); not run again" });
      return false;
    }
    if (read.stream) mark({ stage: "output", text: read.stream });
    if (read.state === "settled" && read.output) {
      settle(read.output);
      void port.forget(id).catch(() => {});
      return false;
    }
    const offset: number = read.next;
    read = await retrying(() => port.read(id, offset, signal), signal);
    if (signal.aborted) return false;
  }
}

/**
 * The state that invoked this Effect exited (D1) — or the host is parking the run. Parking leaves
 * the exec running for the restore to re-attach. An exit kills it and records the abort, "outcome
 * unknown", on the ledger and the feed; the Machine never hears it.
 */
function stopped(self: AnyActorRef, system: AnyActorSystem, effectId: string): void {
  const run = running.get(self);
  running.delete(self);
  run?.controller.abort();
  const binding = boundRun(system);
  if (binding?.hostStopping) return;
  const row = binding?.effectRow?.(effectId);
  if (row?.state !== "intent" || row.kind !== "command") return;
  const port = run?.port;
  if (port) {
    void killUntilKept(port, effectId, run.timeoutMs).then((kept) => {
      if (kept) return;
      binding?.marker?.({
        kind: "effect",
        slot: row.slot,
        effect: effectId,
        stage: "aborted",
        text: "the kill did not reach its Harness; it may run until its timeout",
      });
    });
  }
  // Written now, saved with the transition that stopped it — never inside it: a save mid-transition
  // reads the Machine before its route. A cancel's final save carries it.
  const aborted: EffectRow = { state: "aborted", kind: row.kind, slot: row.slot, at: new Date().toISOString() };
  binding?.recordEffect?.(effectId, aborted, "with-transition");
  binding?.marker?.({
    kind: "effect",
    slot: row.slot,
    effect: effectId,
    stage: "aborted",
    text: "its state exited while it ran: stopped; outcome unknown",
  });
}

/**
 * Send the kill until the Harness keeps it. The start may still be on the wire, so the kill can
 * reach the Harness first — it keeps an unknown id as killed, and that start then runs nothing — or
 * be lost to a transport fault, so it is sent again with backoff. Bounded by the command's timeout:
 * past it the Harness's own timer has ended the group. False when it never reached the Harness.
 */
async function killUntilKept(port: ExecPort, id: string, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      await port.kill(id);
      return true;
    } catch (err) {
      if (err instanceof ExecRefused || Date.now() + wait > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, wait / 2 + Math.random() * (wait / 2)).unref());
    }
  }
}

/**
 * The unbound logic of a command with Open parts (ADR-0054) — its argv, an Open secret in its env,
 * or both. `rebuild` calls this constructor again, whole, with the bound parts; a binding that
 * names one of two Open parts gives a command still Open in the other.
 */
function openCommandOf(
  parts: CommandParts | OpenCommandParts,
  rebuild: (binding: EffectBinding) => unknown,
): EffectLogic<any, CommandOutput> {
  const opened = openPartsOf(parts);
  return openEffectLogic(parts, opened, (binding) => {
    if (binding.url !== undefined || (binding.argv !== undefined && !opened.includes("argv"))) {
      throw new Error(
        `a command's Open parts here are its ${opened.join(" and ")} — bind it with ${effectBindingShape(opened)}`,
      );
    }
    return rebuild(binding) as EffectLogic<unknown, unknown>;
  });
}

/** A command's options with the binding's secret named in its env, where `secret(open)` stood. */
function bindCommand(binding: EffectBinding, options: CommandOptions): CommandOptions {
  if (binding.secret === undefined || options.env === undefined) return options;
  return { ...options, env: bindOpenSecretIn(options.env, binding.secret) };
}

/** argv with each slot filled from the input — one argument per entry. */
function argvOf(slot: string, parts: CommandParts, input: unknown): string[] {
  const values = (input ?? {}) as Record<string, unknown>;
  return parts.argv.map((a) => {
    if (typeof a === "string") return a;
    const value = values[a.arg];
    if (typeof value !== "string") {
      throw new Error(
        `command "${slot}": argv slot <${a.arg}> has no string value in its input ` +
          `(got ${value === undefined ? "nothing" : typeof value}) — map it in the invoke's input`,
      );
    }
    return value;
  });
}

/** Ask again on a transport failure, with backoff, until it answers or the Effect stops. For a
 * read only: a read runs nothing. A start goes through `startOnce`. */
async function retrying<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      return await call();
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof ExecRefused) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait / 2 + Math.random() * (wait / 2)));
      if (signal.aborted) throw err;
    }
  }
}

function parseDuration(d: Duration): number {
  const n = Number.parseFloat(d);
  if (!(n > 0)) throw new Error(`command: timeout "${d}" is not a positive duration (like "90s", "10m", "1h")`);
  return d.endsWith("h") ? n * 3_600_000 : d.endsWith("m") ? n * 60_000 : n * 1000;
}

/**
 * Make a `command` Effect: an actor slot that runs one program in the Workspace's Sandbox when a
 * state invokes it. Put it under `actors` and invoke it by its key: `actors: { tests:
 * command(["node", "--test"]) }`, then `invoke: { src: "tests", onDone: … }`.
 *
 * `argv` is a list, never shell text: each entry is one argument. An `arg("name")` entry is filled
 * from the invoke's `input` (`input: { name: "…" }`), as one argument whatever its text. To use a
 * shell, write it: `["sh", "-c", "…"]`.
 *
 * Where it runs:
 * - With no Effect secret in `env`, in the enclosing Workspace's Sandbox, beside the Agent. It runs
 *   in the Worktree that `worktree` of the invoke's input names, or in `/work` in a Workspace with
 *   no Repo Slot. The Agent's Working tools also run there.
 * - With an Effect secret in `env`, in a Command pod of that Workspace, which the Effector of its
 *   Custodian drives, against a commit of the branch. This is the branch tip when it starts, or
 *   with `pin: true` the commit that the invoke's `input.sha` names. The output then says
 *   `dirty: true` when the Worktree held edits that the command did not see.
 *
 * Every outcome is output for `onDone`, never an error: `{ outcome: "exited", code, tail }`,
 * `{ outcome: "timeout", tail }`, `{ outcome: "killed", signal, tail }`, or `{ outcome: "unknown",
 * reason }` when jr2 cannot know what happened. `tail` is the end of the output stream.
 *
 * After an Orchestrator restart:
 * - A command with no Effect secret in `env` never runs twice. jr2 attaches to it again, or settles
 *   `unknown`.
 * - A command with an Effect secret in `env` runs again, in a new Command pod, when the Effector no
 *   longer holds it. It runs against the same commit. If jr2 has no commit for it, it settles
 *   `unknown`.
 *
 * When the state exits, the command stops: jr2 kills its process group. `onError` is only for a
 * Machine or config defect.
 *
 * It refuses, when you call it:
 * - an empty `argv`: `command(argv): argv is a non-empty list — each entry one argument, never
 *   shell text`
 * - an entry that is not a string or `arg()`: `command(argv): an argv entry is a string or
 *   arg("name"), got <entry>`
 * - a `timeout` that is not a positive duration: `command: timeout "<timeout>" is not a positive
 *   duration (like "90s", "10m", "1h")`
 * - an `env` name that is not a variable name, or `PATH`, `HOME` or `TMPDIR`: ``command(argv, {
 *   env }): "<name>" is not a variable the author sets — PATH, HOME and TMPDIR are the Effector's
 *   (ADR-0067)``
 * - `pin: true` with no Effect secret in `env`: ``command(argv, { pin: true }) names no secret in
 *   its env: `pin` chooses the commit a credentialed command runs against in a Command pod, and a
 *   command that names no secret runs in the live Worktree (ADR-0067) — name its secret,
 *   command(argv, { env: { NAME: secret("x") }, pin: true }), or drop `pin` ``
 *
 * And when it starts, with no Effect secret in `env`:
 * - outside a `workspace()`: `command "<slot>" runs in the Sandbox of a Workspace, and
 *   its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
 * - no `worktree` under Repo Slots: `` command "<slot>" runs under a Workspace with Repo Slots
 *   (<slots>) and its input names no `worktree`: say which, a Worktree that a cut gave or
 *   `<slot>/default` ``
 * - an `arg()` with no string in `input`: `command "<slot>": argv slot <<name>> has no string
 *   value in its input (got <type>) — map it in the invoke's input`. The angle brackets around the
 *   arg's name are in the text: `argv slot <file>`. `<type>` is `nothing` when `input` has no such
 *   field, or the type of its value, such as `number`.
 *
 * And when it starts, with an Effect secret in `env`:
 * - outside a `workspace()`: `command "<slot>" runs in the Effector of a Workspace's Custodian, and
 *   its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
 * - a Workspace with no Repo Slot: `command "<slot>" runs under a Workspace with no Repo Slot: a
 *   command with an Effect secret runs against one commit of a Repo Slot's branch, and there is
 *   none — declare a Repo Slot, or name no secret in its env, and it runs in /work beside the Agent
 *   (ADR-0051)`. `jr2 up` refuses it first, with the same reason
 * - a `worktree` that no cut made in this Sandbox: the output is `exited` 127, with `no cut made
 *   <path> in this Sandbox: cut it with worktree()` in its tail. A detached Worktree gets the same
 *   form
 * - `pin: true` and an `input.sha` that is not a full commit id: `command "<slot>" (pin): its
 *   input's sha is not a full commit id`
 * - an `arg()` with no string in `input`: the same text as above.
 *
 * @param argv - The program and its arguments: strings and `arg("name")` entries. Or `open`, in a
 *   Machine that you publish as a package, for the Instance that registers it to bind with
 *   `customize()`.
 * @param options - Optional. `timeout`: `"90s"`, `"10m"` or `"1h"`, default
 *   `"10m"`; when it expires, the output is `timeout`. `tail`: how many characters of the end of
 *   the output stream to keep, default 4096. `env`: environment variables. Each value is
 *   `secret("name")` for the value of an Effect secret, or `secret("name").path` for the path of a
 *   file that holds it. `pin`: `true` to run against the commit in `input.sha`. Use `pin` only
 *   with an Effect secret in `env`.
 * @returns The actor logic of the Effect's slot. Its output is a `CommandOutput`.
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
 *             guard: ({ event }) => event.output.outcome === "exited" && event.output.code === 0,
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
export function command<const A extends readonly (string | Arg)[], const Opt extends CommandOptions = CommandOptions>(
  argv: A,
  options?: Opt,
): EffectLogic<CommandInput<A, Opt["pin"], Opt>, CommandOutput> & OpenOf<EnvOpenParts<Opt>>;

/**
 * Make a `command` Effect whose argv is Open: `command(open, options)`, in a Machine that you
 * publish as a package. The Instance that registers the Machine binds the argv one time:
 * `customize(machine, { effects: { <slot>: { argv } } })`. {@link command} tells the rest, and
 * what it refuses.
 *
 * @param argv - `open`.
 * @param options - Optional. The same options as for a written argv.
 * @returns The actor logic of the Effect's slot. Its output is a `CommandOutput`.
 *
 * @see docs/guides/bind-open-parts.md
 * @see docs/reference/decisions/0054-the-kit-ships-machines-and-a-shipped-machine-leaves-its-parts-open.md
 */
export function command<const Opt extends CommandOptions = CommandOptions>(
  argv: typeof open,
  options?: Opt,
): EffectLogic<OpenCommandInput<Opt["pin"], Opt>, CommandOutput> & OpenEffect<"argv" | EnvOpenParts<Opt>>;
export function command(
  argv: readonly (string | Arg)[] | typeof open,
  options: CommandOptions = {},
  // The implementation of the overloads above: each one states the input type.
): EffectLogic<any, CommandOutput> {
  // THE authoring surface for a `command` Effect (ADR-0067). `argv` is never shell text — an
  // `arg("x")` entry is ONE argument, filled from the invoke's input — and `sh -c` is the author's
  // explicit choice. Bound to the real exec port here; `commandWith` above is the seam the
  // unit tests share.
  //
  // An Open argv (ADR-0054) is the composer's to bind with `customize()`; see open-effect.ts.
  return commandWith(
    (endpoint, pinned) => createExecPort({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
    argv as readonly (string | Arg)[],
    options,
  );
}
