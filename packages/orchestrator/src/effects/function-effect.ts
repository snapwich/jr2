// What a Script and a Query share as Effects (ADR-0090): the definition that their slot carries, the shape of their
// arguments, and the logic of their slot.
//
// A slot carries two things. `effect` is its plain data, as on each Effect (effect.ts): what `jr2 up` and the Machine doc
// read. The DEFINITION is the function with its options, under a `Symbol.for` key as the binder of an Open Effect is
// (open-effect.ts), so a second copy of this module reads it. The Orchestrator reads the schemas and the calls of the
// definition, and never calls its function. The pod of a function walks to the same slot (authoring/function-address.ts)
// and calls it.

import { randomUUID } from "node:crypto";
import type { ActorLogic, AnyActorLogic, AnyActorRef, EventObject } from "xstate";
import type { z } from "zod";
import { boundRun, type AnyActorSystem, type RunBinding } from "../turns/registration.ts";
import { ambientHandlesFor, type AmbientHandles } from "../turns/ambient.ts";
import { functionSpent, type EffectLogic, type EffectRow, type EffectSnapshot, type ProgramsLeft } from "./effect.ts";
import { machineOf } from "./effect-waits.ts";
import { functionIdOf } from "./function-run.ts";
import { countedOf, startFunction, type HandlerOf, type PartCount } from "./function-start.ts";
import type { FunctionKind } from "./function-wire.ts";
import type { QueryParts } from "./query-effect.ts";
import type { ScriptParts } from "./script-effect.ts";

/** A function as jr2 holds it: its types are those of `script` and `query`, and nothing here reads them. */
type AnyFunction = (first: never, input: never) => Promise<unknown>;

/** What `script(fn, options)` was called with: the function and its schemas. */
export type ScriptDefinition = {
  readonly kind: "script";
  readonly fn: AnyFunction;
  readonly output: z.ZodType;
  readonly input?: z.ZodType;
};

/** What `query(fn, options)` was called with: the function, its schemas and its calls. `uses` has the Effects as the author
 * made them, with the bound of a state. The Orchestrator builds each request from the parts in `effect.uses` of the slot,
 * which have the bound of a Query ({@link QueryParts}). */
export type QueryDefinition = {
  readonly kind: "query";
  readonly fn: AnyFunction;
  readonly output: z.ZodType;
  readonly input?: z.ZodType;
  readonly uses: Readonly<Record<string, AnyActorLogic>>;
};

/** The definition of a Script or of a Query. Each other option is in the plain data of the slot (`effect`), with its
 * default. */
export type FunctionDefinition = ScriptDefinition | QueryDefinition;

const DEFINITION: unique symbol = Symbol.for("jr2.function.definition");

/** The definition that a slot of a Script or of a Query carries, or undefined for any other logic. Two copies of one slot
 * (a Chart checks a copy of a lent Effect) have the same definition object. */
export function functionOf(logic: unknown): FunctionDefinition | undefined {
  if (typeof logic !== "object" || logic === null) return undefined;
  const definition = (logic as { [DEFINITION]?: FunctionDefinition })[DEFINITION];
  return typeof definition === "object" && definition !== null ? definition : undefined;
}

// --- The shape of the arguments ----------------------------------------------------------------------------

/** The longest delay that one timer holds: Node clamps a longer one to 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The schemas that both kinds have. */
type Shared = { readonly output: z.ZodType; readonly input?: z.ZodType };

/**
 * Refuse what is no function, no options object, or an option that this kind does not have. The types say the same.
 * `why`: what the refusal says in place of the list of the options, for an option that an author can expect.
 */
export function argumentsOf(
  kind: FunctionKind,
  fn: unknown,
  options: unknown,
  known: readonly string[],
  why: Readonly<Record<string, string>>,
): Shared {
  if (typeof fn !== "function") {
    throw new Error(
      `${kind}(): the first argument is the function that it runs, and this one is ${typeof fn} (ADR-0090)`,
    );
  }
  if (typeof options !== "object" || options === null) {
    throw new Error(`${kind}(fn, options): the options are missing, and \`output\` is required (ADR-0090)`);
  }
  const unknown = Object.keys(options).find((key) => !known.includes(key));
  if (unknown !== undefined) {
    const said = Object.hasOwn(why, unknown) ? why[unknown] : `the options are ${known.join(", ")}`;
    throw new Error(`${kind}(): "${unknown}" is not an option; ${said} (ADR-0090)`);
  }
  const { output, input } = options as { output?: unknown; input?: unknown };
  if (!isSchema(output)) throw new Error(`${kind}(): \`output\` is required, and it is a zod schema (ADR-0090)`);
  if (NO_VALUE.has((output as { def?: { type?: string } }).def?.type ?? "")) {
    throw new Error(`${kind}(): \`output\` accepts no value, and a function always returns one (ADR-0090)`);
  }
  if (input !== undefined && !isSchema(input)) throw new Error(`${kind}(): \`input\` is a zod schema (ADR-0090)`);
  return { output, ...(input !== undefined ? { input } : {}) };
}

/** The kinds of a zod schema that accept no value: such a function could only end `invalid`. */
const NO_VALUE: ReadonlySet<string> = new Set(["undefined", "void", "never"]);

const isSchema = (value: unknown): value is z.ZodType =>
  typeof (value as { safeParse?: unknown } | null | undefined)?.safeParse === "function";

/** An option that is `true` or `false`, or absent. */
export function flagOf(kind: FunctionKind, name: string, value: unknown): boolean {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`${kind}(): \`${name}\` is true or false (ADR-0090)`);
  }
  return value === true;
}

/** The timeout in milliseconds. */
export function timeoutOf(kind: FunctionKind, value: unknown, standard: number): number {
  if (value === undefined) return standard;
  const m = typeof value === "string" ? /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(value) : null;
  const ms = m === null ? 0 : Math.round(Number(m[1]) * (m[2] === "h" ? 3_600_000 : m[2] === "m" ? 60_000 : 1000));
  if (!(ms >= 1 && ms <= MAX_TIMER_MS)) {
    throw new Error(
      `${kind}(): timeout ${JSON.stringify(value)} is not a positive duration (like "90s", "10m", "2h") of at most ` +
        "596 hours (ADR-0090)",
    );
  }
  return ms;
}

/** Is this a Query whose `input` schema is no object, so that nothing says the keys of its input? With no schema it has no
 * input, and that of a Script is always an object. */
export function keysUnknown(logic: unknown): boolean {
  const input = functionOf(logic)?.input;
  return input !== undefined && schemaKeysOf(input) === undefined;
}

/** The keys of an `input` schema that is an object. None with no schema, and undefined for a schema of another form. */
export function schemaKeysOf(schema: z.ZodType | undefined): string[] | undefined {
  if (schema === undefined) return [];
  const shape = (schema as { shape?: unknown } | undefined)?.shape;
  return typeof shape === "object" && shape !== null ? Object.keys(shape) : undefined;
}

/** The keys of an `input` schema that a state can leave out: `.optional()`, and each one with a default. */
export function optionalKeysOf(schema: z.ZodType | undefined): { optionalKeys?: readonly string[] } {
  const shape = (schema as { shape?: Record<string, { _zod?: { optin?: unknown } }> } | undefined)?.shape;
  if (typeof shape !== "object" || shape === null) return {};
  const optionalKeys = Object.keys(shape).filter((key) => shape[key]?._zod?.optin === "optional");
  return optionalKeys.length > 0 ? { optionalKeys } : {};
}

// --- The slot ------------------------------------------------------------------------------------------------

type Settle = { type: "jr2.effect.settle"; output: unknown };
type Fault = { type: "jr2.effect.error"; error: unknown };

/** Two signals of a function that this process runs, the count of its programs or calls, and the Workspace of a Script. */
type Running = { exit: AbortController; park: AbortController; count: PartCount; ambient?: AmbientHandles };

/** Each function that this process runs, by its actor. */
const running = new WeakMap<AnyActorRef, Running>();

/** The slot logic of a Script or of a Query. `handlerOf` makes what does the work that the function asks for. Every outcome
 * is output, and a defect of the Machine or of the Instance is the `onError` of the state. */
export function functionEffectLogic<I, O, Parts extends ScriptParts | QueryParts = ScriptParts | QueryParts>(
  parts: Parts,
  definition: FunctionDefinition,
  handlerOf: HandlerOf<Parts>,
): EffectLogic<I, O> {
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
      const ambient = parts.kind === "script" ? ambientHandlesFor(self) : undefined;
      const signals: Running = {
        exit: new AbortController(),
        park: new AbortController(),
        count: { parts: 0 },
        ...(ambient !== undefined ? { ambient } : {}),
      };
      running.set(self, signals);
      const send = (event: Settle | Fault): void => {
        if (signals.exit.signal.aborted || signals.park.signal.aborted) return;
        if (self.getSnapshot().status === "active") self.send(event);
      };
      const { effectId: id, input } = snapshot;
      const { exit, park } = { exit: signals.exit.signal, park: signals.park.signal };
      startFunction({ self, system, id, input, parts, definition, exit, park, count: signals.count }, handlerOf).then(
        (output) => output !== undefined && send({ type: "jr2.effect.settle", output }),
        (error: unknown) => send({ type: "jr2.effect.error", error }),
      );
    },
    getPersistedSnapshot: (snapshot) => snapshot,
  };
  Object.defineProperty(logic, DEFINITION, { value: Object.freeze(definition), enumerable: false });
  Object.freeze(parts);
  const effect: ScriptParts | QueryParts = parts;
  return Object.assign(logic, { effect });
}

/** The state that invoked this function exited, or the host parks the run. A parked function goes on in its pod, and a
 * restore goes on with it. An exit ends the function and each of its programs, and the ledger and the feed say so; the
 * Machine never hears it. */
function stopped(self: AnyActorRef, system: AnyActorSystem, effectId: string, parts: ScriptParts | QueryParts): void {
  const signals = running.get(self);
  running.delete(self);
  const binding = boundRun(system);
  if (binding?.hostStopping) {
    signals?.park.abort(new Error("the host parks the run"));
    return;
  }
  signals?.exit.abort(new Error("the state of the function exited"));
  const row = binding?.effectRow?.(effectId);
  if (row?.state !== "intent" || (row.kind !== "script" && row.kind !== "query")) return;
  const { kind, slot } = row;
  const at = new Date().toISOString();
  const left = leftOf(effectId, row, parts, signals?.ambient);
  binding?.recordEffect?.(
    effectId,
    {
      state: "aborted",
      kind,
      slot,
      ...functionSpent(row),
      ...countedOf(signals?.count),
      ...(left !== undefined ? { left } : {}),
      at,
    },
    "with-transition",
  );
  binding?.marker?.({
    kind: "effect",
    slot,
    ...machineOf(self),
    effect: effectId,
    stage: "aborted",
    text: "its state exited while it ran",
  });
}

/**
 * End each read of this look that nothing follows now: an Orchestrator that ended left it, and no snapshot holds the actor of
 * such a read. Its row says `aborted`, and the pod of a Query is deleted. It gives the ids of the ended reads of this look
 * that have a row, the oldest first. `look`: the place of its Gate, as {@link RunBinding.readsForLook} got it.
 */
export function endLeftReads(binding: RunBinding, look: string): string[] {
  const ended: { id: string; at: string }[] = [];
  /** The Gate, which invokes each read of its look. */
  const child = look.split("/").map(decodeURIComponent).join("/");
  for (const [id, row] of Object.entries(binding.effectRows?.() ?? {})) {
    if (row.look !== look) continue;
    ended.push({ id, at: row.at });
    // A read that ended with a defect has its row in `intent`, too.
    if (row.state !== "intent" || ("defect" in row && row.defect !== undefined)) continue;
    const { kind, slot } = row;
    // A Gate that closes calls this inside the transition.
    const at = new Date().toISOString();
    binding.recordEffect?.(id, { state: "aborted", kind, slot, ...functionSpent(row), at }, "with-transition");
    const text = "nothing follows this read now, and its look reads anew";
    binding.marker?.({ kind: "effect", slot, child, effect: id, stage: "aborted", text });
    const { functions } = binding;
    if (kind !== "query" || functions === undefined) continue;
    // It rejects only when the Orchestrator stops, and the next one sweeps.
    void functions.runner.pods.releaseEffect(id, functions.stopping).catch(() => {});
  }
  return ended.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map(({ id }) => id);
}

/** Where the programs of a Script are, or undefined: a Query has none, and a function that got no pod started none. */
function leftOf(
  effect: string,
  row: EffectRow,
  parts: ScriptParts | QueryParts,
  ambient: AmbientHandles | undefined,
): ProgramsLeft | undefined {
  const place = "place" in row ? row.place : undefined;
  // The programs of a lost run ended before its loss went on the row.
  if (parts.kind !== "script" || place === undefined || place.lost || ambient === undefined) return undefined;
  const run = functionIdOf(effect, place.run);
  const { sandbox, endpoint } = ambient;
  return parts.pin
    ? { in: "command-pod", sandbox, script: run }
    : { in: "sandbox", endpoint, placement: sandbox, exec: run, object: place.object };
}
