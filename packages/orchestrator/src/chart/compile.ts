// The Machine that a Chart describes (ADR-0070): `compileChart` builds it with `jr2Setup` over the lent
// parts and the Chart's own Agents. A step of it resolves its references at run time, and a fault of a
// resolution is kept for the Open body (`takeRunFault`).
//
// The door (chart.ts) compiles each Chart one time as its last check, and the Open body
// (open-body-actor.ts) runs what this module builds.

import { posix } from "node:path";
import { isAgent, type AgentDefinition } from "../turns/agent.ts";
import { assign, not, and, or, type UnknownActorLogic, type AnyActorRef, type AnyStateMachine } from "xstate";
import {
  boundFault,
  ChartSizeFault,
  resolveReferences,
  MAX_CONTEXT_DEPTH,
  pathSegments,
  resolveSource,
} from "./references.ts";
import type {
  ChartValue,
  ChartGuard,
  ChartAction,
  ChartTransition,
  ChartTransitions,
  ChartInvoke,
  ChartState,
  AdmittedChart,
} from "./chart.ts";
import { SENT_BY } from "../turns/party.ts";
import {
  COMMIT_ID_FORM,
  echoedValue,
  isCommitId,
  oneOfHolds,
  isEffect,
  inputShapeOf,
  type InputShape,
} from "../effects/effect.ts";
import { functionOf } from "../effects/function-effect.ts";
import { handoffShapeFault } from "../effects/handoff.ts";
import { ambientHandlesFor } from "../turns/ambient.ts";
import { actorPath } from "../turns/registration.ts";
import type { LentParts, OpenBodyDeclaration, OpenBodyOutput } from "../authoring/open-body.ts";
import { agent } from "../turns/agent-slot.ts";
import { markChartAgent } from "../turns/actor.ts";
import { fail, FAILURE_GUARD, failureGuard } from "../turns/fail.ts";
import { isGateSlot } from "../authoring/gate.ts";
import { COMPILED_CHART, jr2Setup } from "../authoring/setup.ts";

/** The kit's test for a cut that settled `ready`, in every Chart beside `jr2.failure`: a cut's own
 * outcomes are output, so a Chart routes on them, and a Chart has no other way to read one. */
export const READY_GUARD = "jr2.ready";

/** The kit's test for a lent Script or Query whose function returned a value (ADR-0090), in every Chart. Each other
 * outcome of a function gives no value. */
export const RETURNED_GUARD = "jr2.returned";

/**
 * Why a Chart's `cwd` is not a place to work, or undefined when it can be: a Repo Slot's folder is no
 * Worktree. There, an Agent's search hits `default/`, and a relative write lands outside each
 * Worktree (ADR-0057, ADR-0075).
 */
export function slotFolderFault(cwd: string, slots: readonly string[]): string | undefined {
  const slot = posix.normalize(cwd).match(/^\/work\/([^/]+)\/?$/)?.[1];
  if (slot === undefined || !slots.includes(slot)) return undefined;
  return `"${cwd}" is a Repo Slot's folder, not a Worktree; \`cwd\` is a Worktree that a cut made, "/work/${slot}/<name>", or "/work/${slot}/default" to read, or "/work"`;
}

/** How an Open body builds what a Chart mints. The default runs a minted Agent over the Harness
 * wire, as `agent()` does; a unit test passes its own port here, as it does for `agentActorWith`. */
export type OpenBodyOptions = {
  /** Build the logic of an Agent the Chart mints, from its slot key and its definition. */
  mintAgent?: (slot: string, definition: AgentDefinition) => UnknownActorLogic;
};

/** The context key the compiled Machine keeps the Chart's `input` under. `$` is no path segment,
 * so no Chart reference or generic action can name it. */
export const CHART_INPUT_KEY = "$input";

/**
 * The keys of the body's input that are a Turn's placement (ADR-0057's `AgentTurnPlacement`): the
 * stub tier's explicit Harness url, and the Sandbox a delivery is scoped to. A Chart carries no
 * url (ADR-0070), so these never reach it: they are not in its `input` scope, not among the keys
 * the door checks `input.*` against, and the body writes them on every Agent Turn its Chart
 * starts. Inside a `workspace()` the wrapper passes none, and a Turn resolves its placement
 * ambiently through the actor chain, as a hand-written Machine's Turn does.
 */
export const PLACEMENT_KEYS = ["endpoint", "sandbox"] as const;

/** `input` without its placement keys: what the Chart reads as `input`. */
export function chartInputOf(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([k]) => !(PLACEMENT_KEYS as readonly string[]).includes(k)));
}

/** The placement in `input`, as strings: what rides each Agent Turn the Chart starts. */
function placementOf(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof input !== "object" || input === null) return out;
  for (const key of PLACEMENT_KEYS) {
    const v = (input as Record<string, unknown>)[key];
    if (typeof v === "string") out[key] = v;
  }
  return out;
}

// --- Compiling a Chart ---------------------------------------------------------------------------

type Args = { context: Record<string, unknown>; event: unknown };

/** The scope a reference resolves in: the run's context and event, and the Chart's input. An
 * invoke's error is a line jr2 writes (see {@link errorAsLine}). */
const scopeOf = (args: Args) => ({
  context: args.context,
  event: errorAsLine(args.event),
  input: chartInputOf((args.context?.[CHART_INPUT_KEY] as Record<string, unknown> | undefined) ?? {}),
});

/** An invoke's error whose message jr2 wrote for a Chart to read: a fault in an input the door could not see. */
class ChartInvokeFault extends Error {}

/**
 * An invoke's error event as a Chart reads it: `event.error` is a line jr2 writes, never the
 * error's own message. A child's error is a defect whose message never reaches the model
 * (ADR-0067, holds.ts), and a Chart's prompts and output reach one; an error message may also
 * name what is internal (an Effector's address). The one exception is a fault jr2 wrote for the
 * Chart: a lent Effect's input that failed its keys.
 */
function errorAsLine(event: unknown): unknown {
  const e = event as { type?: unknown; error?: unknown } | undefined;
  if (typeof e?.type !== "string" || !e.type.startsWith("xstate.error.actor.")) return event;
  const child = e.type.slice("xstate.error.actor.".length);
  const line =
    e.error instanceof ChartInvokeFault
      ? e.error.message
      : `the invoke "${child}" failed; its error is a defect the Orchestrator logs, and a Chart never reads it (ADR-0067)`;
  return { ...e, error: line };
}

/**
 * A reference that resolved to nothing at run time. The door admits what its dataflow check can
 * see (rule 7), and a run's data can still lack a path it admitted (a read before the state that
 * writes it). The body settles `refused` with the reference named, never an error: an error of
 * the body is a defect, and the planner would never get a report (D-A).
 */
export class ChartRunFault extends Error {
  /** The whole report line, when the fault is not a reference that resolved to nothing. */
  readonly line: string | undefined;
  constructor(message: string, line?: string) {
    super(message);
    this.line = line;
  }
}

/** The fault the last resolution threw, read by the body after its delegate threw: xstate wraps a
 * guard's throw in an Error of its own, so the class alone does not survive. */
let runFault: ChartRunFault | ChartSizeFault | undefined;

/** The fault that the last resolution threw, one time: a second call gives undefined. */
export function takeRunFault(): ChartRunFault | ChartSizeFault | undefined {
  const fault = runFault;
  runFault = undefined;
  return fault;
}

/** The fault the body settles on for an error of a resolution: the `size` ceiling, or `refused`. */
function faultOf(err: unknown): ChartRunFault | ChartSizeFault {
  return err instanceof ChartSizeFault ? err : new ChartRunFault(err instanceof Error ? err.message : String(err));
}

function resolveAt(template: ChartValue, args: Args): unknown {
  try {
    const value = resolveReferences(template, scopeOf(args));
    // The value goes to a child or to a lent part, and the save of the run holds the input of a child. A small
    // text can name one large value of the context many times.
    const over = boundFault("a value that the Chart gives", value, measured, depths);
    if (over !== undefined) throw new ChartSizeFault(over);
    return value;
  } catch (err) {
    runFault = faultOf(err);
    throw runFault;
  }
}

const resolver = (template: ChartValue) => (args: Args) => resolveAt(template, args);

/**
 * The copy of `value` with `fn(old)` at `path`; objects and lists are copied, never changed. An
 * index above a list's length is refused, and an index equal to it appends: a list has no holes. A
 * write at index 100 000 000 made a list of that length, which ended the process at each restore.
 */
function withPath(
  value: unknown,
  path: Array<string | number>,
  fn: (old: unknown) => unknown,
  action: string,
  whole: Array<string | number> = path,
): unknown {
  if (path.length === 0) return fn(value);
  const [head, ...rest] = path as [string | number, ...Array<string | number>];
  if (typeof head === "number") {
    const list = Array.isArray(value) ? [...value] : [];
    if (head > list.length) {
      const listAt = ["context", ...whole.slice(0, whole.length - rest.length - 1)].join(".");
      runFault = new ChartRunFault(
        `index ${head} is above the list's length`,
        `(run time): a \`${action}\` at context.${whole.join(".")} writes at index ${head} of ${listAt}, a list of ${list.length} items; a write is at an index at most the list's length (the length appends), so a list has no holes`,
      );
      throw runFault;
    }
    list[head] = withPath(list[head], rest, fn, action, whole);
    return list;
  }
  const obj = typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};
  (obj as Record<string, unknown>)[head] = withPath((obj as Record<string, unknown>)[head], rest, fn, action, whole);
  return obj;
}

/**
 * The sizes of the objects of a run's data that a size check measured whole. A run's data is never
 * changed in place, so the check after each write measures only what the write made new. The check
 * after each step (`held`) measures with no memo, so a lent action that changes data in place gets
 * past this check only to the end of its step.
 */
const measured = new WeakMap<object, number>();
/** Their depths, as {@link measured} holds their sizes. */
const depths = new WeakMap<object, number>();

/**
 * A context that a generic `set` or `append` made, held to the bounds of the run data at once
 * (`boundFault`): its size and its depth. The check after the whole transition comes too late: an `entry` of many writes grew the context past
 * the heap inside one transition.
 */
function sized(context: Record<string, unknown>): Record<string, unknown> {
  const over = boundFault("the Chart's context", context, measured, depths);
  if (over === undefined) return context;
  runFault = new ChartSizeFault(over);
  throw runFault;
}

/** The segments of the path that a generic action writes. Each segment is one level of the context, and
 * {@link withPath} makes the levels with a recursion, so a path past the bound stops here. */
function writePath(path: string): Array<string | number> {
  const segments = pathSegments(path);
  if (segments.length <= MAX_CONTEXT_DEPTH) return segments;
  runFault = new ChartSizeFault(
    `the Chart's context nests more than ${MAX_CONTEXT_DEPTH} deep; an Open body holds at most that`,
  );
  throw runFault;
}

/** The copy of `value` without `path`. */
function withoutPath(value: unknown, path: Array<string | number>): unknown {
  if (typeof value !== "object" || value === null || path.length === 0) return value;
  const [head, ...rest] = path as [string | number, ...Array<string | number>];
  if (Array.isArray(value)) {
    if (typeof head !== "number" || head >= value.length) return value;
    const list = [...value];
    if (rest.length) list[head] = withoutPath(list[head], rest);
    else list.splice(head, 1);
    return list;
  }
  if (!Object.hasOwn(value, head)) return value;
  const obj = { ...(value as Record<string, unknown>) };
  if (rest.length) obj[head] = withoutPath(obj[head], rest);
  else delete obj[head];
  return obj;
}

/** `absent`: a `set` or `append` from one reference that resolved to nothing writes nothing. */
type PathParams = { path: string; value?: unknown; by?: number; absent?: boolean };

/** The four generic actions (ADR-0070), implemented once, as `assign`s driven by their params. */
const GENERIC = {
  set: assign(({ context }: { context: Record<string, unknown> }, p: PathParams) =>
    p.absent ? context : sized(withPath(context, writePath(p.path), () => p.value, "set") as Record<string, unknown>),
  ),
  append: assign(({ context }: { context: Record<string, unknown> }, p: PathParams) =>
    p.absent
      ? context
      : sized(
          withPath(
            context,
            writePath(p.path),
            (old) => [...(Array.isArray(old) ? old : old === undefined ? [] : [old]), p.value],
            "append",
          ) as Record<string, unknown>,
        ),
  ),
  increment: assign(
    ({ context }: { context: Record<string, unknown> }, p: PathParams) =>
      withPath(
        context,
        writePath(p.path),
        (old) => (typeof old === "number" ? old : 0) + (p.by ?? 1),
        "increment",
      ) as Record<string, unknown>,
  ),
  clear: assign(({ context }: { context: Record<string, unknown> }, p: PathParams) => {
    const segments = pathSegments(p.path);
    // A top-level key is assigned `undefined`: `assign` merges, so a key it leaves out stays.
    if (segments.length === 1) return { [segments[0]!]: undefined };
    return withoutPath(context, segments) as Record<string, unknown>;
  }),
} as Record<string, unknown>;

function guardOf(g: ChartGuard): unknown {
  if (typeof g === "string") return g;
  if ("not" in g) return not(guardOf(g.not) as never);
  if ("and" in g) return and(g.and.map(guardOf) as never);
  if ("or" in g) return or(g.or.map(guardOf) as never);
  if (g.params === undefined) return { type: g.type };
  // `jr2.sentBy`'s params are a literal `{ id }`, which the party walk reads (ADR-0015).
  if (g.type === SENT_BY) return { type: g.type, params: g.params };
  return { type: g.type, params: resolver(g.params) };
}

function actionOf(a: ChartAction): unknown {
  const action = a as { type: string; path?: string; from?: ChartValue; by?: number; params?: ChartValue };
  switch (action.type) {
    case "set":
    case "append": {
      const { path, from } = action;
      return {
        type: action.type,
        params: (args: Args) => {
          let source: { value: unknown } | undefined;
          try {
            source = resolveSource(from, scopeOf(args));
          } catch (err) {
            runFault = faultOf(err);
            throw runFault;
          }
          return source ? { path, value: source.value } : { path, absent: true };
        },
      };
    }
    case "increment":
      return { type: "increment", params: { path: action.path, by: action.by ?? 1 } };
    case "clear":
      return { type: "clear", params: { path: action.path } };
    default:
      return action.params === undefined
        ? { type: action.type }
        : { type: action.type, params: resolver(action.params) };
  }
}

function transitionOf(t: ChartTransition): unknown {
  if (typeof t === "string") return t;
  const out: Record<string, unknown> = {};
  if (t.target !== undefined) out.target = t.target;
  if (t.guard !== undefined) out.guard = guardOf(t.guard);
  if (t.actions !== undefined) out.actions = t.actions.map(actionOf);
  if (t.reenter !== undefined) out.reenter = t.reenter;
  if (t.description !== undefined) out.description = t.description;
  return out;
}

function transitionsOf(ts: ChartTransitions): unknown {
  return Array.isArray(ts) ? ts.map(transitionOf) : transitionOf(ts);
}

/** `jr2.ready` and `jr2.returned`: does the output of the invoke have this outcome? On an `onDone`. */
const outcomeIs =
  (outcome: string) =>
  ({ event }: { event: unknown }): boolean =>
    (event as { output?: { outcome?: unknown } } | undefined)?.output?.outcome === outcome;

const mapValues = <T, U>(o: Record<string, T>, fn: (v: T) => U): Record<string, U> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fn(v)]));

/**
 * Why a resolved Effect input is not exactly the Effect's input keys, each a string, or any value for a key
 * that an `input` schema reads (ADR-0070: "the resolved object again at invoke time"), or undefined
 * when it is. The door checked the literal parts; a reference may still resolve to a value that is no string.
 * Of a Script or a Query (`isFunction`), its start reads each value: a wrong `worktree` or `sha` is
 * its outcome `invalid`, as an input that the schema refuses is (ADR-0090).
 */
function effectInputFault(shape: InputShape, value: unknown, isFunction: boolean): string | undefined {
  const given = typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value) : undefined;
  const known = [...shape.required, ...shape.optional, ...(shape.oneOf ?? [])];
  // A Handoff's key takes a Handoff, whose shape is checked here; the cut checks it against the
  // run's ledger (ADR-0080).
  const fits = (k: string): boolean => {
    const v = (value as Record<string, unknown>)[k];
    if (isFunction || shape.values?.includes(k)) return v !== undefined;
    return shape.handoffs?.includes(k) ? handoffShapeFault(v) === undefined : typeof v === "string";
  };
  const ok =
    given !== undefined &&
    shape.required.every((k) => given.includes(k)) &&
    given.every((k) => known.includes(k) && fits(k)) &&
    oneOfHolds(shape, given);
  const commits = isFunction ? undefined : shape.commits;
  const sha = commits?.find((k) => given?.includes(k) && !isCommitId((value as Record<string, unknown>)[k]));
  if (sha !== undefined) {
    const got = echoedValue((value as Record<string, unknown>)[sha]);
    return `its ${sha} resolved to ${got}, which is no full commit id: ${COMMIT_ID_FORM}`;
  }
  const strings = known.filter((k) => !shape.values?.includes(k));
  const each = shape.values
    ? strings.length
      ? `${strings.join(", ")} a string`
      : "each with a value"
    : shape.handoffs?.length
      ? `${shape.handoffs.join(", ")} a Handoff, and each other a string`
      : "each a string";
  return ok
    ? undefined
    : `its input resolved to ${echoedValue(value)}; it takes ${known.join(", ") || "nothing"}, ${each} (ADR-0070)`;
}

const checkedEffects = new WeakMap<object, UnknownActorLogic>();

/**
 * A lent Effect as a Chart invokes it: the Effect itself (its brand and every method, by the
 * prototype), whose start refuses an input that fails its keys. The refusal is THAT invoke's
 * error, so the Chart's `onError` takes it: a throw in the input mapper would end the whole Chart.
 */
function checkedEffect(slot: string, logic: UnknownActorLogic): UnknownActorLogic {
  if (!isEffect(logic)) return logic;
  const shape = inputShapeOf(logic.effect);
  if (shape === undefined) return logic;
  const hit = checkedEffects.get(logic);
  if (hit) return hit;
  const checked = Object.create(logic) as UnknownActorLogic;
  checked.getInitialSnapshot = (scope, input) => {
    // An Effect that takes nothing, invoked with no input, is a whole input: the door let it through.
    const fault =
      input === undefined && shape.required.length === 0 && !shape.oneOf
        ? undefined
        : effectInputFault(shape, input, functionOf(logic) !== undefined);
    if (fault === undefined) return logic.getInitialSnapshot(scope, input);
    return {
      status: "error",
      output: undefined,
      error: new ChartInvokeFault(`the lent Effect "${slot}": ${fault}`),
    } as never;
  };
  checkedEffects.set(logic, checked);
  return checked;
}

const checkedAgents = new WeakMap<object, UnknownActorLogic>();

/**
 * An Agent as a Chart invokes it: the Agent itself, whose start refuses a resolved `cwd` that is a
 * Repo Slot's folder. A reference hides that value from the door. The check is in `start`, because
 * the Workspace's handles are registered at a start, and a Chart's first invoke resolves before
 * that. The refusal is THAT invoke's error, as in {@link checkedEffect}.
 */
function checkedAgent(slot: string, logic: UnknownActorLogic): UnknownActorLogic {
  const hit = checkedAgents.get(logic);
  if (hit) return hit;
  const checked = Object.create(logic) as UnknownActorLogic;
  checked.start = (snapshot, scope) => {
    const cwd = ((snapshot as { input?: unknown }).input as { cwd?: unknown } | undefined)?.cwd;
    const reads = (logic as { definition?: { workspace?: unknown } }).definition?.workspace !== "none";
    const repos = reads && typeof cwd === "string" ? ambientHandlesFor(scope.self)?.repos : undefined;
    const fault = repos ? slotFolderFault(cwd as string, Object.keys(repos)) : undefined;
    if (fault !== undefined) throw new ChartInvokeFault(`the Agent "${slot}": ${fault}`);
    logic.start?.(snapshot, scope);
  };
  checkedAgents.set(logic, checked);
  return checked;
}

/** The lent actors as a Chart invokes them: each Effect and Agent checked at its start. */
export function chartActors(actors: Record<string, UnknownActorLogic>): Record<string, UnknownActorLogic> {
  return Object.fromEntries(
    Object.entries(actors).map(([slot, logic]) => [
      slot,
      isAgent(logic) ? checkedAgent(slot, logic) : checkedEffect(slot, logic),
    ]),
  );
}

/** An Agent Turn's input with `prompt` and `cwd` as strings: a whole placeholder may resolve to
 * an object or a number, which a Turn's Frame never takes, so it is written as text (JSON for an
 * object or a list), as an interpolated placeholder is. The body's own placement rides it (see
 * {@link PLACEMENT_KEYS}): the Chart named none. */
function turnInput(value: unknown, placement: Record<string, string>): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const out = { ...(value as Record<string, unknown>), ...placement };
  for (const key of ["prompt", "cwd"]) {
    const v = out[key];
    if (v === undefined || typeof v === "string") continue;
    out[key] = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
  }
  return out;
}

/**
 * A Chart Gate's input with its `gate` id below the body's own actor path: a Chart cannot take
 * the caller-facing name of a Gate of its wrapper (gate.ts: two live Gates with one id fail at
 * invoke), and a human told to approve that name approves the wrapper's Gate, not the Chart's.
 * `self` is the body's actor, which runs the compiled Machine.
 */
function gateInput(value: unknown, self: AnyActorRef): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const id = (value as { gate?: unknown }).gate;
  if (typeof id !== "string") return value;
  return { ...(value as Record<string, unknown>), gate: [...actorPath(self), id].join(".") };
}

function invokeOf(inv: ChartInvoke, agents: ReadonlySet<string>, gates: ReadonlySet<string>): unknown {
  const out: Record<string, unknown> = { src: inv.src };
  if (inv.id !== undefined) out.id = inv.id;
  if (inv.input !== undefined) {
    const template = inv.input;
    // Resolved at invoke time, with `{ context, event, input }` (ADR-0070).
    out.input = agents.has(inv.src)
      ? (args: Args) => turnInput(resolveAt(template, args), placementOf(args.context?.[CHART_INPUT_KEY]))
      : inv.src === "gate" || gates.has(inv.src)
        ? (args: Args & { self: AnyActorRef }) => gateInput(resolveAt(template, args), args.self)
        : (args: Args) => resolveAt(template, args);
  }
  if (inv.onDone !== undefined) out.onDone = transitionsOf(inv.onDone);
  if (inv.onError !== undefined) out.onError = transitionsOf(inv.onError);
  return out;
}

function stateOf(st: ChartState, agents: ReadonlySet<string>, gates: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (st.type !== undefined) out.type = st.type;
  if (st.initial !== undefined) out.initial = st.initial;
  if (st.history !== undefined) out.history = st.history;
  if (st.states !== undefined) out.states = mapValues(st.states, (child) => stateOf(child, agents, gates));
  if (st.invoke !== undefined)
    out.invoke = Array.isArray(st.invoke)
      ? st.invoke.map((inv) => invokeOf(inv, agents, gates))
      : invokeOf(st.invoke, agents, gates);
  if (st.on !== undefined) out.on = mapValues(st.on, transitionsOf);
  if (st.always !== undefined) out.always = transitionsOf(st.always);
  if (st.after !== undefined) out.after = mapValues(st.after, transitionsOf);
  if (st.entry !== undefined) out.entry = st.entry.map(actionOf);
  if (st.exit !== undefined) out.exit = st.exit.map(actionOf);
  if (st.meta !== undefined) out.meta = st.meta;
  if (st.tags !== undefined) out.tags = [...st.tags];
  if (st.description !== undefined) out.description = st.description;
  return out;
}

/** How {@link compileChart} builds what is not in the Chart. */
export type CompileOptions = OpenBodyOptions & {
  /** The machine id when the Chart names none: the Open body's slot key. Default `"chart"`. */
  id?: string;
};

/**
 * Build the Machine a Chart describes (ADR-0070), with `jr2Setup` over: the lent actors by their
 * slot names, `agent(def)` for each Agent the Chart mints, the kit's `gate`, and `fail()` where the
 * body lends it; the lent guards, `jr2.sentBy`, `jr2.failure`, `jr2.ready` and `jr2.returned`; the lent actions and the four
 * generic ones; the lent delays. Every reference resolves at invoke time, so the Machine holds the
 * text's shape and no run's data. The Chart's
 * input is the context key {@link CHART_INPUT_KEY}; a done Chart outputs `{ outcome: "done",
 * output }`, its root `output` resolved (a state has none). The transitions ceiling
 * is xstate's `maxIterations` as well, so a guarded `always` loop that never ends in one macrostep
 * still ends. `jr2Setup`'s own refusals (a parallel state below an Agent's) throw here, but not its
 * `agent.fault` refusal: in a Chart that route is optional, and the body sends an `agent.fault` that
 * no transition of the Chart takes to the Machine that invoked it (ADR-0074).
 */
export function compileChart(
  admitted: AdmittedChart,
  lent: LentParts,
  decl: OpenBodyDeclaration,
  options: CompileOptions = {},
): AnyStateMachine {
  const text = admitted.chart;
  const mint = options.mintAgent ?? ((_slot: string, definition: AgentDefinition) => agent(definition));
  const minted = mapValues(admitted.agents, (def) => def);
  const actors: Record<string, UnknownActorLogic> = chartActors(lent.actors);
  // Each Agent the Chart mints is marked: its metrics count it as `chart` (ADR-0087).
  for (const [slot, def] of Object.entries(minted)) actors[slot] = checkedAgent(slot, markChartAgent(mint(slot, def)));
  // The kit's Part that fails the run, where the body lends it (ADR-0073): no slot of the wrapper's.
  if (decl.lends.fail === true) actors.fail = fail();
  // The slots an invoke runs an Agent Turn in: the lent Agents and the Chart's own.
  const agentSlots = new Set([
    ...Object.keys(lent.actors).filter((slot) => isAgent(lent.actors[slot])),
    ...Object.keys(minted),
  ]);
  // The lent Gate slots (ADR-0011): an authored gate id sits below the body's actor path, as the kit
  // Gate's does.
  const gateSlots = new Set(Object.keys(lent.actors).filter((slot) => isGateSlot(lent.actors[slot])));
  const initialContext = text.context ?? {};
  const config = {
    id: text.id ?? options.id ?? "chart",
    context: ({ input }: { input: unknown }) => ({
      ...(JSON.parse(JSON.stringify(initialContext)) as Record<string, unknown>),
      [CHART_INPUT_KEY]: input ?? {},
    }),
    initial: text.initial,
    states: mapValues(text.states, (st) => stateOf(st, agentSlots, gateSlots)),
    output: ({ context, event }: Args) =>
      ({
        outcome: "done",
        output: text.output !== undefined ? resolveAt(text.output, { context, event }) : undefined,
      }) satisfies OpenBodyOutput,
    options: { maxIterations: decl.ceilings.transitions },
    // In a Chart the `agent.fault` route is optional (ADR-0070): the Open body sends an `agent.fault`
    // that no transition takes to its parent, so `createMachine` does not refuse a state with none.
    [COMPILED_CHART]: true,
  };
  return jr2Setup({
    events: admitted.events,
    actors,
    // `jr2.failure` is in every Chart, as `jr2.sentBy` is: a predicate, with no capability (ADR-0073).
    guards: {
      ...(lent.guards as Record<string, unknown>),
      [FAILURE_GUARD]: failureGuard,
      [READY_GUARD]: outcomeIs("ready"),
      [RETURNED_GUARD]: outcomeIs("returned"),
    } as never,
    actions: { ...(lent.actions as Record<string, unknown>), ...GENERIC } as never,
    delays: lent.delays as never,
  }).createMachine(config as never) as unknown as AnyStateMachine;
}
