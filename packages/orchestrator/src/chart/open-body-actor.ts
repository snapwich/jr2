// The Open body at run time (ADR-0070): `openBody(declaration)`, the door of one body and of a Chart
// wrapper, and the actor logic that runs the Chart a run binds. What `openBody` declares and lends is in
// authoring/open-body.ts, and the Machine of a Chart is built in compile.ts.

import {
  declarationFaults,
  frozen,
  openBodyDeclarationOf,
  lentOf,
  lentIn,
  openBodiesOf,
  isOpenBody,
  durationMs,
  type OpenBodyDeclaration,
  type OpenBodyLogic,
  type LentParts,
  type Implementations,
  type OpenBodyOutput,
  type Ceilings,
} from "../authoring/open-body.ts";
import {
  compileChart,
  takeRunFault,
  chartActors,
  chartInputOf,
  CHART_INPUT_KEY,
  type OpenBodyOptions,
  type CompileOptions,
} from "./compile.ts";
import type {
  AnyStateMachine,
  AnyActorRef,
  AnyActorScope,
  AnyEventObject,
  UnknownActorLogic,
  AnyMachineSnapshot,
} from "xstate";
import { admitChart, ChartRefusal, chartDigest, chartTextHash, type AdmittedChart } from "./chart.ts";
import { wrapperBodyOf, composesSandbox, sandboxPartsOf } from "../authoring/parts.ts";
import { open } from "../turns/open.ts";
import { isAgent } from "../turns/agent.ts";
import { isEffect } from "../effects/effect.ts";
import { boundMachineFor, attachBoundMachine } from "../turns/vocabulary.ts";
import { jsonOver, MAX_CONTEXT_SIZE, ChartSizeFault } from "./references.ts";
import { ambientHandlesFor } from "../turns/ambient.ts";
import { boundRun } from "../turns/registration.ts";

// It validates the declaration now, so a bad one fails where the Machine is written, and returns
// actor logic branded with it. `jr2Setup` resolves every lent name against its own `actors`,
// `guards`, `actions` and `delays` at createMachine, and stamps the result with `attachLent`
// (ADR-0070).
/**
 * Make an Open body: the actor slot that a Chart binds. Put it in `actors`, and invoke it from a
 * state with `{ chart, ...input }`. `chart` is the TOML text of a Chart, or `{ name }` for a named
 * Chart of this wrapper. The other keys are the input of the Chart, which it reads as
 * `{{input.<key>}}`. A Machine with an Open body is a Chart wrapper.
 *
 * Each Agent Turn of the Chart runs where the Open body runs: in the Sandbox of its `workspace()`,
 * or on the Instance Harness. The Open body ends with an {@link OpenBodyOutput}.
 *
 * It refuses a declaration that is not correct: `openBody: <problem>; <problem>`, for example
 * `ceilings.turns: missing; an Open body states every ceiling`. `createMachine` refuses a lent
 * name that the Machine does not have: `machine "<id>": Open body "<slot>": lends.agents: "<name>"
 * is no actor slot of this Machine; its actors: <slots>`.
 *
 * @param decl - What a Chart can use, and its limits (see {@link OpenBodyDeclaration}).
 * @returns The actor logic of the slot.
 *
 * @example
 * ```ts
 * import { assign } from "xstate";
 * import { z } from "zod";
 * import { agent, chartSchema, fail, jr2Setup, openBody, type OpenBodyOutput } from "@jr2/orchestrator";
 *
 * // `chart` is a Chart's TOML text, so a run input can carry one, and Charts can have names.
 * const door = z.object({ topic: z.string(), chart: chartSchema });
 * type Input = z.infer<typeof door>;
 * type Context = Input & { result?: OpenBodyOutput };
 *
 * export const machine = jr2Setup({
 *   types: {} as { context: Context; input: Input },
 *   actors: {
 *     writer: agent({
 *       model: "anthropic/claude-haiku-5-5",
 *       workspace: "none",
 *       instructions: "You write clear, short text for engineers.",
 *     }),
 *     body: openBody({
 *       lends: { agents: ["writer"] },
 *       allows: { models: [], workspace: [] },
 *       ceilings: { turns: 6, wallClock: "15m", transitions: 200, fanOut: 1, size: 65536 },
 *     }),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "notes",
 *   input: door,
 *   context: ({ input }) => ({ ...input }),
 *   // The fault of `writer` when a Chart does not route it: the Open body sends it here.
 *   on: { "agent.fault": ".failed" },
 *   initial: "running",
 *   states: {
 *     running: {
 *       invoke: {
 *         src: "body",
 *         input: ({ context }: { context: Context }) => ({ chart: context.chart, topic: context.topic }),
 *         onDone: { target: "done", actions: assign({ result: ({ event }) => event.output as OpenBodyOutput }) },
 *       },
 *     },
 *     done: { type: "final" },
 *     failed: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/charts.md
 * @see docs/guides/run-a-chart-by-name.md
 * @see docs/guides/let-an-agent-write-a-chart.md
 * @see docs/reference/decisions/0070-a-machine-lends-its-parts-to-a-chart.md
 */
export function openBody(decl: OpenBodyDeclaration): OpenBodyLogic {
  return openBodyWith(decl);
}

/** {@link openBody} with the options a test seam needs. The declaration is validated the same way. */
export function openBodyWith(decl: OpenBodyDeclaration, options: OpenBodyOptions = {}): OpenBodyLogic {
  const faults = declarationFaults(decl);
  if (faults.length) throw new Error(`openBody: ${faults.join("; ")}`);
  const declaration = frozen(decl);
  const logic = openBodyLogic(declaration, options);
  bodyOptions.set(logic, options);
  return Object.assign(logic, { openBody: declaration }) as OpenBodyLogic;
}

/** The options each Open body slot was built with, so a copy keeps them. */
const bodyOptions = new WeakMap<object, OpenBodyOptions>();

/**
 * A new Open body slot with the same declaration and options: what `customize()` stamps a retuned
 * lent set on, so the Machine it was given keeps its own (ADR-0049: two customizations of one
 * import are two Machines).
 */
export function copyOpenBody(logic: OpenBodyLogic): OpenBodyLogic {
  const options = bodyOptions.get(logic) ?? {};
  const declaration = openBodyDeclarationOf(logic);
  const copy = openBodyLogic(declaration, options);
  bodyOptions.set(copy, options);
  return Object.assign(copy, { openBody: declaration }) as OpenBodyLogic;
}

// --- The actor half ------------------------------------------------------------------------------
// The logic `openBody()` returns DELEGATES to a Machine compiled from the Chart (ADR-0070). At
// start it reads `input.chart` (the text, or the name of a Chart of the run's own wrapper, D-C),
// admits it against the declaration and the lent set it has NOW, compiles it with `jr2Setup` (so
// an Agent the Chart's states invoke derives its Menu from the Chart's events, as under any
// Machine), and runs it in its own snapshot. The snapshot is the compiled Machine's, plus the
// Chart's text and hash, the start time and the counters: xstate's own `value`, `context` and
// `children` stay where `durability.ts`, `runChildren` and the timers read them. Restore admits
// the text again and compiles the same Machine (ADR-0007). A Chart the door refuses settles the
// body with a `refused` output, never an error (D-A): the wrapper routes it with `onDone`, and a
// planner reads the report as a link in its Chain. An error of the body stays a defect.

/** The event the body sends itself when its wall clock runs out (xstate's own delayed event). */
export const WALL_CLOCK_EVENT = "jr2.openBody.wallClock";

type Counters = { turns: number; transitions: number };

/** What the body keeps beside the compiled Machine's snapshot. `chart` and `chartHash` are absent
 * on a body that bound no Chart (a refusal at start). */
type BodyFields = { chart?: string; chartHash?: string; startedAt: number; counters: Counters };

type BodySnapshot = Record<string, unknown> &
  BodyFields & {
    status: string;
    machine?: AnyStateMachine;
    children?: Record<string, AnyActorRef>;
    context?: Record<string, unknown>;
  };

const EMPTY_LENT: LentParts = { actors: {}, guards: {}, actions: {}, delays: {} };

/**
 * The lent set an Open body's actor has NOW: the live implementations of the Machine that invoked
 * it, by the lent names (ADR-0049: a part resolves through the live actor's logic, so a run's
 * `provide()` and a `customize()` retune are what the Chart borrows), or the set `jr2Setup`
 * stamped when nothing a Machine invoked it.
 */
function liveLentOf(self: AnyActorRef, logic: object): LentParts {
  const parent = (self._parent as { logic?: unknown } | undefined)?.logic as AnyStateMachine | undefined;
  const stamped = lentOf(logic as OpenBodyLogic);
  if (!parent?.root) return stamped ?? EMPTY_LENT;
  return lentIn(parent.implementations as Implementations, openBodyDeclarationOf(logic as OpenBodyLogic));
}

/** The refusal line of a compile's throw: `jr2Setup`'s own checks over the Chart (rule 6). */
const compileLine = (err: unknown): string => `(chart): ${err instanceof Error ? err.message : String(err)}`;

/**
 * The door's whole check of a Chart for one Open body (ADR-0070: "admission is static and
 * mandatory"): {@link admitChart}, then the compile `jr2Setup` runs over the Chart, with no run
 * (a parallel region below an Agent's state, a `sentBy` that names no party). A throw of the
 * compile is a refusal line, so the HTTP door, a PUT, a publish and the body refuse alike. Throws
 * ChartRefusal.
 */
export function admitBodyChart(
  text: unknown,
  decl: OpenBodyDeclaration,
  lent: LentParts,
  options: { inputKeys?: readonly string[]; repoSlots?: readonly string[] } = {},
): AdmittedChart {
  const admitted = admitChart(text, decl, lent, {
    ...(options.inputKeys ? { inputKeys: options.inputKeys } : {}),
    ...(options.repoSlots ? { repoSlots: options.repoSlots } : {}),
  });
  try {
    compileChart(admitted, lent, decl);
  } catch (err) {
    if (err instanceof ChartRefusal) throw err;
    throw new ChartRefusal([compileLine(err)]);
  }
  return admitted;
}

const isMachine = (logic: unknown): logic is AnyStateMachine =>
  typeof logic === "object" &&
  logic !== null &&
  typeof (logic as { config?: unknown }).config === "object" &&
  typeof (logic as { implementations?: unknown }).implementations === "object";

/**
 * The Machine that declares the Open bodies of `machine`, seen through jr2's transparent wrappers
 * (ADR-0049: `workspace()` and `pool()` are transparent to their body), with the slot route down
 * to it. A Chart wrapper that is a `workspace()`'s body is still the run's Chart wrapper: the door
 * is the `workspace()`'s, and the bodies and the lent set are the inner Machine's. `machine`
 * itself, with an empty route, when it declares an Open body or is no wrapper.
 */
export function chartWrapperMachineOf(machine: AnyStateMachine): { machine: AnyStateMachine; route: string[] } {
  let at = machine;
  const route: string[] = [];
  const seen = new Set<AnyStateMachine>([machine]);
  while (!openBodiesOf(at).length) {
    const slot = wrapperBodyOf(at);
    const child = slot === undefined ? undefined : (at.implementations.actors as Record<string, unknown>)[slot];
    if (slot === undefined || !isMachine(child) || seen.has(child)) break;
    seen.add(child);
    route.push(slot);
    at = child;
  }
  return { machine: at, route };
}

/**
 * Admit a Chart for the Open body `slot` of `machine` (ADR-0070), seen through transparent
 * wrappers, with the lent set the Machine's implementations hold. Throws ChartRefusal.
 */
export function admitOpenBodyChart(
  machine: AnyStateMachine,
  slot: string,
  text: unknown,
  inputKeys?: readonly string[],
): AdmittedChart {
  const inner = chartWrapperMachineOf(machine).machine;
  const logic = (inner.implementations.actors as Record<string, unknown>)[slot];
  if (!isOpenBody(logic)) throw new Error(`machine "${machine.id}" has no Open body "${slot}"`);
  const decl = openBodyDeclarationOf(logic);
  const repoSlots = repoSlotsAround(machine);
  return admitBodyChart(text, decl, lentIn(inner.implementations as Implementations, decl), {
    ...(inputKeys ? { inputKeys } : {}),
    ...(repoSlots ? { repoSlots } : {}),
  });
}

/** The Repo Slots of the `workspace()` around a Chart wrapper, where the door can see one: the
 * wrapper IS the `workspace()`. Undefined: an Open map, or a Workspace that a parent state invokes,
 * whose slots this door cannot read. Then the Open body's own door reads them off the running
 * Workspace, and a Turn's or an Effect's start refuses what no door could see. */
export function repoSlotsAround(machine: AnyStateMachine): readonly string[] | undefined {
  if (!composesSandbox(machine)) return undefined;
  const { repos } = sandboxPartsOf(machine);
  return repos === open ? undefined : Object.keys(repos);
}

/**
 * Admit a Chart field of a Chart wrapper's door (ADR-0070), the door a run's start runs before the
 * run exists. The door cannot tell which Open body a field feeds, so the Chart is admitted against
 * each body, and it is admitted when one body admits it; else each line names its body when there
 * are two or more. `input.*` references are not checked here: the Chart's `input` is what the
 * wrapper's invoke sends, which the door cannot see, and the body checks them at its start. Throws
 * ChartRefusal.
 */
export function admitWrapperChart(machine: AnyStateMachine, text: unknown): AdmittedChart {
  const inner = chartWrapperMachineOf(machine).machine;
  const bodies = openBodiesOf(inner);
  if (!bodies.length) throw new Error(`machine "${machine.id}" declares no Open body`);
  const report: string[] = [];
  for (const { slot, logic } of bodies) {
    const decl = openBodyDeclarationOf(logic);
    try {
      const repoSlots = repoSlotsAround(machine);
      return admitBodyChart(text, decl, lentIn(inner.implementations as Implementations, decl), {
        ...(repoSlots ? { repoSlots } : {}),
      });
    } catch (err) {
      if (!(err instanceof ChartRefusal)) throw err;
      report.push(...err.report.map((line) => (bodies.length > 1 ? `body "${slot}": ${line}` : line)));
    }
  }
  throw new ChartRefusal(report);
}

// One compile per Chart text and id, per declaration, per process (the brief's memo by hash): the
// lent implementations vary per run and are put in with `provide`, which keeps the config, so the
// vocabulary and the seats `jr2Setup` attached stay. What the compile reads off the lent set is
// the KIND of each lent actor (an Agent's invoke input is a Turn's), so the key holds the kinds:
// a run whose `provide()` lends a fake in an Agent's place compiles a Machine of its own. Bounded:
// the least recently used Machine goes first, so distinct one-shot Charts do not grow the process.
const compiled = new WeakMap<OpenBodyDeclaration, Map<string, AnyStateMachine>>();

/** The compiled Machines one declaration keeps. */
export const COMPILE_MEMO_SIZE = 64;

const kindOf = (logic: unknown): string => (isAgent(logic) ? "agent" : isEffect(logic) ? "effect" : "machine");

function compiledFor(
  admitted: AdmittedChart,
  lent: LentParts,
  decl: OpenBodyDeclaration,
  options: CompileOptions,
): AnyStateMachine {
  let byKey = compiled.get(decl);
  if (!byKey) compiled.set(decl, (byKey = new Map()));
  // The full digest: a 12-hex hash is a display, and two texts that share one must never share a
  // Machine.
  const kinds = Object.keys(lent.actors)
    .sort()
    .map((slot) => `${slot}:${kindOf(lent.actors[slot])}`)
    .join(",");
  const key = `${chartDigest(admitted.chart)}#${admitted.chart.id ?? options.id ?? "chart"}#${kinds}`;
  let machine = byKey.get(key);
  if (machine) {
    byKey.delete(key);
    byKey.set(key, machine);
    return machine;
  }
  try {
    machine = compileChart(admitted, lent, decl, options);
  } catch (err) {
    if (err instanceof ChartRefusal) throw err;
    throw new ChartRefusal([compileLine(err)]);
  }
  byKey.set(key, machine);
  if (byKey.size > COMPILE_MEMO_SIZE) byKey.delete(byKey.keys().next().value!);
  return machine;
}

/** The compiled Machines a declaration's memo holds now: a test reads the bound. */
export function compiledCount(decl: OpenBodyDeclaration): number {
  return compiled.get(decl)?.size ?? 0;
}

/** The Machine an Open body's actor runs: compiled from its Chart, with the lent parts it has now.
 * What `invokingMachine` consults first, so an Agent or a Gate a Chart's state invokes resolves its
 * vocabulary, its Menu and its iid as under any Machine. Undefined for any other actor. */
export function boundMachineOf(actor: AnyActorRef): AnyStateMachine | undefined {
  return boundMachineFor(actor);
}

/** A Chart a persisted (or live) snapshot tree binds: the child ids down to its body, the body's
 * slot key, and the text and hash the body keeps. */
export type BoundChart = { path: string[]; src: string; chart: string; chartHash: string };

/** {@link BoundChart} with the slot key of every actor on the path, root's child first: what the
 * host resolves the body slot through, Machine by Machine. */
export type BoundChartRoute = BoundChart & { srcs: string[] };

/** Every Chart bound in a snapshot tree, with the slot route to its body. Both shapes a run's tree
 * arrives in are read: a live actor's children are actor refs, a persisted one's `{ src, snapshot }`. */
export function boundChartRoutesOf(snapshot: unknown): BoundChartRoute[] {
  const out: BoundChartRoute[] = [];
  const walk = (snap: unknown, path: string[], srcs: string[]): void => {
    const children = (snap as { children?: Record<string, unknown> } | undefined)?.children ?? {};
    for (const [id, entry] of Object.entries(children)) {
      const child = entry as { src?: unknown; snapshot?: unknown; getSnapshot?: () => unknown };
      const inner = (typeof child.getSnapshot === "function" ? child.getSnapshot() : child.snapshot) as
        | { chart?: unknown; chartHash?: unknown; status?: unknown }
        | undefined;
      const src = typeof child.src === "string" ? child.src : "";
      const at = [...path, id];
      const route = [...srcs, src];
      if (inner && typeof inner.chart === "string" && typeof inner.chartHash === "string") {
        out.push({ path: at, src, srcs: route, chart: inner.chart, chartHash: inner.chartHash });
      }
      walk(inner, at, route);
    }
  };
  walk(snapshot, [], []);
  return out;
}

/** Every Chart bound in a snapshot tree (D-B: the text and hash ride the body's own snapshot). */
export function boundChartsOf(persisted: unknown): BoundChart[] {
  return boundChartRoutesOf(persisted).map(({ srcs: _srcs, ...chart }) => chart);
}

const isLoop = (err: unknown): boolean => err instanceof Error && err.message.startsWith("Infinite loop detected");

const fieldsOf = (s: BodyFields): BodyFields => ({
  ...(s.chart !== undefined ? { chart: s.chart } : {}),
  ...(s.chartHash !== undefined ? { chartHash: s.chartHash } : {}),
  startedAt: s.startedAt,
  counters: { ...s.counters },
});

/** Is this the `{ name }` form of a body's `chart` input? */
function isChartName(raw: unknown): raw is { name: string } {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    Object.keys(raw).length === 1 &&
    typeof (raw as { name?: unknown }).name === "string"
  );
}

/** The event the body sends itself when an Agent Turn starts below one of its children: a lent
 * Machine's Turn, which no transition of the body sees, counted where the body's counters are. */
export const TURN_EVENT = "jr2.openBody.turn";

/**
 * A scope whose `defer` holds each function until the delegate returns. xstate defers the start
 * of each child a macrostep spawns; a macrostep the transitions ceiling aborts (or a reference
 * that resolved to nothing) is in no snapshot, so its children must never start: their Turns would
 * run outside every counter, and CANCEL could not reach them. `flush` hands the held functions to
 * the body's own scope, in order, and every later `defer` goes there at once (before the body
 * starts, xstate runs the initial actions later, and they defer through this scope then); `drop`
 * discards them, and every later one.
 */
function buffered(scope: AnyActorScope): { scope: AnyActorScope; flush: () => void; drop: () => void } {
  const held: Array<() => void> = [];
  let mode: "hold" | "forward" | "drop" = "hold";
  return {
    scope: {
      ...scope,
      defer: (fn: () => void) => {
        if (mode === "hold") held.push(fn);
        else if (mode === "forward") scope.defer(fn);
      },
    } as AnyActorScope,
    flush: () => {
      mode = "forward";
      for (const fn of held.splice(0)) scope.defer(fn);
    },
    drop: () => {
      mode = "drop";
      held.length = 0;
    },
  };
}

/** The Turns a body's actor counts, at any depth below it, and its watch on the actor system. */
type TurnWatch = { turns: number; unsubscribe: () => void };
const turnWatches = new WeakMap<AnyActorRef, TurnWatch>();

const isBelow = (ref: AnyActorRef, self: AnyActorRef): boolean => {
  for (let p = ref._parent; p; p = p._parent) if (p === self) return true;
  return false;
};

/**
 * Count every Agent Turn that starts below the body (ADR-0070: the Turns counter is the Open
 * body's), a lent Machine's included: an Agent actor CREATED below it, not one restored (a restore
 * re-attaches a Turn that was counted). The Turn one past the ceiling is stopped before its
 * deferred start, so it is never admitted, and the body is told; a Turn below a child is told too,
 * so the count rides the body's snapshot.
 */
function watchTurns(self: AnyActorRef, turns: number, ceiling: number): TurnWatch {
  turnWatches.get(self)?.unsubscribe();
  const watch: TurnWatch = { turns, unsubscribe: () => {} };
  const sub = self.system.inspect((ev) => {
    if (ev.type !== "@xstate.actor") return;
    const ref = ev.actorRef as AnyActorRef & { logic?: unknown; options?: { snapshot?: unknown; state?: unknown } };
    if (!isAgent(ref.logic) || ref.options?.snapshot !== undefined || ref.options?.state !== undefined) return;
    if (!isBelow(ref, self)) return;
    watch.turns += 1;
    if (watch.turns > ceiling) (ref as unknown as { _stop: () => void })._stop();
    if (watch.turns > ceiling || ref._parent !== self) self.send({ type: TURN_EVENT });
  });
  watch.unsubscribe = () => sub.unsubscribe();
  turnWatches.set(self, watch);
  return watch;
}

/**
 * Does a transition of the Chart take this event now? xstate's own selection, guards and all. A
 * guard that throws (a reference that resolved to nothing) counts as a take: the step then runs
 * the guard again, and settles the body `refused` with the reference named.
 */
function takes(machine: AnyStateMachine, snapshot: BodySnapshot, event: AnyEventObject): boolean {
  try {
    return machine.getTransitionData(snapshot as never, event as never).length > 0;
  } catch {
    takeRunFault();
    return true;
  }
}

/** The actor logic of an Open body: a custom ActorLogic that delegates to the compiled Chart. */
export function openBodyLogic(decl: OpenBodyDeclaration, options: OpenBodyOptions = {}): UnknownActorLogic {
  const wallMs = durationMs(decl.ceilings.wallClock) ?? Number.POSITIVE_INFINITY;
  const c = decl.ceilings;

  const settled = (output: OpenBodyOutput, fields: BodyFields, from?: BodySnapshot): BodySnapshot => ({
    status: "done",
    output,
    error: undefined,
    value: from?.value ?? {},
    context: {},
    children: {},
    historyValue: {},
    ...fields,
  });

  /** Settle with `output` and stop the body's children (a ceiling, a run-time refusal). */
  const settleWith = (
    output: OpenBodyOutput,
    from: BodySnapshot,
    fields: BodyFields,
    scope: AnyActorScope,
  ): BodySnapshot => {
    for (const child of Object.values(from.children ?? {})) {
      if ((child as { _parent?: unknown })._parent === scope.self) scope.stopChild(child);
    }
    return settled(output, fields, from);
  };

  /** Settle on a ceiling (ADR-0070): the body's output names it, and its children are stopped. */
  const ceiling = (
    which: keyof Ceilings,
    detail: string,
    from: BodySnapshot,
    fields: BodyFields,
    scope: AnyActorScope,
  ): BodySnapshot => settleWith({ outcome: "ceiling", ceiling: which, detail }, from, fields, scope);

  const turnsDetail = (turns: number) =>
    `the Chart started ${turns} Agent Turns; this Open body's ceiling is ${c.turns}`;

  /** The counters and the ceilings a transition's result is held to: Turns started, children live,
   * the size of the context and the output. */
  const held = (next: AnyMachineSnapshot, fields: BodyFields, scope: AnyActorScope): BodySnapshot => {
    const turns = turnWatches.get(scope.self)?.turns ?? fields.counters.turns;
    const counted: BodyFields = { ...fields, counters: { ...fields.counters, turns } };
    const out = { ...(next as unknown as Record<string, unknown>), ...counted } as BodySnapshot;
    // A generic `set` or `append` can copy a structure into itself, so a context that is small in
    // memory (shared references) can double its JSON on each transition; every save, status read
    // and feed frame writes that JSON. So the data a Chart holds is bounded too.
    const big = jsonOver(next.context, MAX_CONTEXT_SIZE)
      ? "context"
      : next.status === "done" && jsonOver(next.output, MAX_CONTEXT_SIZE)
        ? "output"
        : undefined;
    if (big) {
      return ceiling(
        "size",
        `the Chart's ${big} is more than ${MAX_CONTEXT_SIZE} bytes of JSON; an Open body holds at most that`,
        out,
        counted,
        scope,
      );
    }
    if (next.status !== "active") return out;
    if (turns > c.turns) return ceiling("turns", turnsDetail(turns), out, counted, scope);
    // A child that is done while its state is still active is no longer live (xstate removes it
    // only when its state exits).
    const children = Object.values((next.children ?? {}) as Record<string, AnyActorRef>);
    const live = children.filter((child) => child.getSnapshot()?.status === "active").length;
    if (live > c.fanOut) {
      return ceiling(
        "fanOut",
        `the Chart has ${live} children live at once; this Open body's ceiling is ${c.fanOut}`,
        out,
        counted,
        scope,
      );
    }
    return out;
  };

  const transitionsDetail = (n: number) =>
    `the Chart took ${n} microsteps; this Open body's ceiling is ${c.transitions}`;

  /**
   * Run one step of the compiled Machine over a buffered scope, and hold its result to the
   * ceilings. The transitions ceiling is a microstep budget for the whole run (ADR-0070): each
   * step counts the microsteps xstate takes (its `@xstate.microstep` inspection events), and the
   * step may take at most what is left (xstate's `maxIterations`, set per step on the body's own
   * Machine), so a macrostep that never comes to rest ends too. Past the budget the body settles
   * `ceiling`; a reference that resolved to nothing settles `refused`. Either way the aborted
   * step's deferred starts are dropped: its children never run.
   */
  const step = (
    machine: AnyStateMachine,
    run: (scope: AnyActorScope) => AnyMachineSnapshot,
    from: BodySnapshot,
    fields: BodyFields,
    scope: AnyActorScope,
  ): BodySnapshot => {
    const { scope: inner, flush, drop } = buffered(scope);
    // `provide()` gave this body a Machine of its own, so its options are this run's alone.
    (machine.options as { maxIterations?: number }).maxIterations = Math.max(
      1,
      c.transitions - fields.counters.transitions,
    );
    let microsteps = 0;
    const counting = scope.system.inspect((ev) => {
      if (ev.type === "@xstate.microstep" && ev.actorRef === scope.self) microsteps++;
    });
    takeRunFault();
    let next: AnyMachineSnapshot;
    try {
      next = run(inner);
    } catch (err) {
      drop();
      // Set by a resolver inside `run`.
      const fault = takeRunFault();
      if (isLoop(err)) {
        const total = fields.counters.transitions + microsteps;
        return ceiling(
          "transitions",
          `${transitionsDetail(Math.max(total, c.transitions + 1))}, and it did not come to rest`,
          from,
          { ...fields, counters: { ...fields.counters, transitions: total } },
          scope,
        );
      }
      if (fault instanceof ChartSizeFault) return ceiling("size", fault.message, from, fields, scope);
      if (fault !== undefined) {
        return settleWith(
          {
            outcome: "refused",
            report: [
              fault.line ?? `(run time): ${fault.message}; the door admitted it, and the run's data does not hold it`,
            ],
          },
          from,
          fields,
          scope,
        );
      }
      throw err;
    } finally {
      counting.unsubscribe();
    }
    const counted: BodyFields = {
      ...fields,
      counters: { ...fields.counters, transitions: fields.counters.transitions + microsteps },
    };
    if (counted.counters.transitions > c.transitions) {
      drop();
      return ceiling("transitions", transitionsDetail(counted.counters.transitions), from, counted, scope);
    }
    const out = held(next, counted, scope);
    // A ceiling `held` reached stopped the new children, so their deferred starts do nothing.
    flush();
    return out;
  };

  /** Admit and compile a Chart text, and record the Machine the actor runs. Throws ChartRefusal. */
  const bind = (self: AnyActorRef, text: unknown, inputKeys: readonly string[]) => {
    const lent = liveLentOf(self, logic);
    // A Chart that comes after the Workspace started finds its slots here. A Chart in the step that
    // starts the Workspace comes before them, and the wrapper's door or the Turn's start saw it.
    const repos = ambientHandlesFor(self)?.repos;
    const admitted = admitChart(text, decl, lent, { inputKeys, ...(repos ? { repoSlots: Object.keys(repos) } : {}) });
    const src = (self as { src?: unknown }).src;
    const machine = compiledFor(admitted, lent, decl, {
      ...options,
      ...(typeof src === "string" ? { id: src } : {}),
    }).provide({
      actors: chartActors(lent.actors),
      guards: lent.guards,
      actions: lent.actions,
      delays: lent.delays,
    } as Parameters<AnyStateMachine["provide"]>[0]);
    attachBoundMachine(self, machine);
    return { admitted, machine };
  };

  /** Is `ref` the body of a transparent wrapper (ADR-0049: `workspace()`, `pool()`)? */
  const isTransparentBody = (ref: AnyActorRef): boolean => {
    const parent = (ref._parent as { logic?: unknown } | undefined)?.logic;
    return isMachine(parent) && wrapperBodyOf(parent) === (ref as { src?: unknown }).src;
  };

  /** The Chart a body's `chart` input names: its text, or a named Chart of the run's own wrapper. */
  const chartOf = (raw: unknown, scope: AnyActorScope): unknown => {
    if (raw === undefined || raw === null) {
      throw new ChartRefusal(["chart: the Open body's input carries no `chart` (its text, or { name })"]);
    }
    if (!isChartName(raw)) return raw;
    // D-C: a name resolves among the Charts of the wrapper that is the run's Workflow, seen through
    // the transparent wrappers above it; a body whose wrapper another Machine invokes resolves none.
    let wrapper = scope.self._parent;
    while (wrapper?._parent && isTransparentBody(wrapper)) wrapper = wrapper._parent;
    if (wrapper?._parent !== undefined) {
      throw new ChartRefusal([
        `chart.name: "${raw.name}" — a Chart is named only under the Chart wrapper that is the run's own Workflow, ` +
          "and this Open body's Chart wrapper is invoked by another Machine; pass the Chart's text (ADR-0070)",
      ]);
    }
    const text = boundRun(scope.system)?.chartNamed?.(raw.name);
    if (text === undefined) {
      throw new ChartRefusal([`chart.name: the run's Chart wrapper has no Chart named "${raw.name}"`]);
    }
    return text;
  };

  /** The keys of the Chart's `input` that hold a value: a key sent as undefined is absent, and
   * the body's placement is never the Chart's to read. */
  const keysOf = (input: Record<string, unknown>): string[] =>
    Object.keys(chartInputOf(input)).filter((k) => input[k] !== undefined);

  /** The body is done with the system: its Turn watch ends. */
  const release = (self: AnyActorRef, snap: BodySnapshot): BodySnapshot => {
    if (snap.status !== "active") {
      turnWatches.get(self)?.unsubscribe();
      turnWatches.delete(self);
    }
    return snap;
  };

  const logic = {
    getInitialSnapshot(scope: AnyActorScope, input: unknown): BodySnapshot {
      const base: BodyFields = { startedAt: Date.now(), counters: { turns: 0, transitions: 0 } };
      const { chart: raw, ...chartInput } = (input ?? {}) as Record<string, unknown>;
      try {
        const text = chartOf(raw, scope);
        const { admitted, machine } = bind(scope.self, text, keysOf(chartInput));
        const fields: BodyFields = { ...base, chart: admitted.text, chartHash: admitted.hash };
        watchTurns(scope.self, 0, c.turns);
        const from = settled({ outcome: "done", output: undefined }, fields);
        const out = step(
          machine,
          (inner) => machine.getInitialSnapshot(inner as never, chartInput) as AnyMachineSnapshot,
          from,
          fields,
          scope,
        );
        if (out.status === "active") {
          // The wall clock is xstate's own delayed event, so a parked Chart still ends; the run
          // host records it with the run's other timers and arms it again at restore (timers.ts).
          scope.defer(() => {
            (scope.system as unknown as { scheduler: Scheduler }).scheduler.schedule(
              scope.self,
              scope.self,
              { type: WALL_CLOCK_EVENT },
              wallMs,
              WALL_CLOCK_EVENT,
            );
          });
        }
        return release(scope.self, out);
      } catch (err) {
        if (!(err instanceof ChartRefusal)) throw err;
        return release(scope.self, settled({ outcome: "refused", report: err.report }, base));
      }
    },

    transition(snapshot: BodySnapshot, event: AnyEventObject, scope: AnyActorScope): BodySnapshot {
      const machine = snapshot.machine;
      if (snapshot.status !== "active" || !machine) return snapshot;
      const fields = fieldsOf(snapshot);
      if (event.type === "xstate.stop") {
        release(scope.self, { ...snapshot, status: "stopped" });
        return {
          ...(machine.transition(snapshot as never, event, scope as never) as object),
          ...fields,
        } as BodySnapshot;
      }
      if (event.type === TURN_EVENT) {
        // A Turn started below a child of the body: the count rides the snapshot, and one past
        // the ceiling settles the body (the Turn itself was stopped before it started).
        const turns = turnWatches.get(scope.self)?.turns ?? fields.counters.turns;
        const counted: BodyFields = { ...fields, counters: { ...fields.counters, turns } };
        if (turns > c.turns) return release(scope.self, ceiling("turns", turnsDetail(turns), snapshot, counted, scope));
        return { ...snapshot, ...counted };
      }
      const elapsed = Date.now() - fields.startedAt;
      if (event.type === WALL_CLOCK_EVENT || elapsed >= wallMs) {
        return release(
          scope.self,
          ceiling(
            "wallClock",
            `the Chart ran ${decl.ceilings.wallClock} by the wall clock; this Open body's ceiling is ${decl.ceilings.wallClock}`,
            snapshot,
            fields,
            scope,
          ),
        );
      }
      if (fields.counters.transitions >= c.transitions) {
        return release(
          scope.self,
          ceiling("transitions", transitionsDetail(fields.counters.transitions), snapshot, fields, scope),
        );
      }
      // An `agent.fault` that no transition of the Chart takes goes to the Machine that invoked the
      // body, unchanged (ADR-0074): in a Chart the route is optional, and the parent's `agent.fault`
      // route is the route for a Chart's Agents too. The body does not step the Chart: the parent's
      // route decides, and its exit stops the body. With no parent route that takes it, the run
      // host faults the run, as for any `agent.fault` that no transition took.
      if (event.type === "agent.fault" && !takes(machine, snapshot, event)) {
        // Relayed from the body, as `sendBack` relays from an Agent: the run host reads a relayed
        // event's source, so a pick held in the parent is answered as for an Agent of its own.
        const parent = scope.self._parent;
        const system = scope.system as unknown as { _relay(from: unknown, to: unknown, e: AnyEventObject): void };
        if (parent) scope.defer(() => system._relay(scope.self, parent, event));
        return snapshot;
      }
      return release(
        scope.self,
        step(
          machine,
          (inner) => machine.transition(snapshot as never, event, inner as never) as AnyMachineSnapshot,
          snapshot,
          fields,
          scope,
        ),
      );
    },

    getPersistedSnapshot(snapshot: BodySnapshot, options?: unknown): unknown {
      const fields = fieldsOf(snapshot);
      if (!snapshot.machine) {
        const { machine: _m, ...plain } = snapshot;
        return { ...plain, ...fields };
      }
      return { ...(snapshot.machine.getPersistedSnapshot(snapshot as never, options as never) as object), ...fields };
    },

    restoreSnapshot(persisted: unknown, scope: AnyActorScope): BodySnapshot {
      const p = persisted as BodySnapshot;
      if (p.status !== "active" || p.chart === undefined) return p;
      let hash: string | undefined;
      try {
        hash = chartTextHash(p.chart);
      } catch (err) {
        if (!(err instanceof ChartRefusal)) throw err;
      }
      if (hash !== p.chartHash) {
        throw new Error(`Open body: the Chart's hash ${String(p.chartHash)} does not match its text (${hash})`);
      }
      const input = (p.context?.[CHART_INPUT_KEY] ?? {}) as Record<string, unknown>;
      // Admitted again against the declaration and the lent set the actor has NOW: a lent slot the
      // Assembly dropped refuses (D-B). The host checks this before it restores; a refusal here is
      // the body's error.
      const { machine } = bind(scope.self, p.chart, keysOf(input));
      // The Turns counted so far ride the snapshot; a restored Agent re-attaches and is not counted.
      watchTurns(scope.self, p.counters?.turns ?? 0, c.turns);
      const inner = machine.restoreSnapshot!(p as never, scope as never) as object;
      return { ...inner, ...fieldsOf(p) } as BodySnapshot;
    },

    start(snapshot: BodySnapshot): void {
      if (snapshot.status === "active" && snapshot.machine) snapshot.machine.start?.(snapshot as never);
    },
  };
  return logic as unknown as UnknownActorLogic;
}

/** xstate's system scheduler, as the wall clock arms it (an xstate internal; timers.ts reads it too). */
type Scheduler = {
  schedule: (source: AnyActorRef, target: AnyActorRef, event: AnyEventObject, delay: number, id?: string) => void;
};
