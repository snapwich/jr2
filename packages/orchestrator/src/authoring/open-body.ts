// The Open body (ADR-0070): the body slot a Chart wrapper declares and a run binds with a Chart.
// `openBody(declaration)` is a slot constructor placed in `actors`, as `agent()` is, and its
// declaration states three things: what the slot LENDS a Chart by slot name, what a Chart may
// DEFINE (the models and the Workspace access of its own Agents), and the CEILINGS that bound a
// Chart's run. Nothing a Chart names resolves anywhere but here.
//
// This file is what a Machine and the door (`admitChart`, chart/chart.ts) read of an Open body: the
// brand, the validation of a declaration, and the lent set `jr2Setup` stamps at createMachine. It runs
// nothing. `openBody()` and the actor that runs a Chart are in chart/open-body-actor.ts.

import { type AnyStateMachine, type UnknownActorLogic } from "xstate";
import { type WorkspaceAccess } from "../turns/agent.ts";
import { type Duration } from "../effects/effect.ts";
import { functionOf } from "../effects/function-effect.ts";

// ADR-0070: "counters are the Open body's".
/**
 * The limits that an Open body sets on its Chart. Each one is a positive bound. When the Chart gets
 * to one, the Open body stops it and ends with `{ outcome: "ceiling", ceiling, detail }`.
 */
export type Ceilings = {
  /** The Agent Turns that start under the Open body, at all levels. The Turns of a lent Machine
   * count too. */
  turns: number;
  /** The time from the start of the Open body, such as `"30m"`. At most about 596 hours. */
  wallClock: Duration;
  /** The transitions of the Chart in the whole run. xstate has no guard against a loop, so this is
   * the guard. */
  transitions: number;
  /** The children that run under the Open body at one time. */
  fanOut: number;
  /** The size of the Chart's TOML text, in bytes of UTF-8. At most 1048576 (1 MiB). */
  size: number;
};

/** The largest `ceilings.size` a declaration may state: 1 MiB. */
export const MAX_CHART_SIZE = 1024 * 1024;

/** The parts of the Chart wrapper that a Chart can use, by their keys in `actors`, `guards`,
 * `actions` and `delays`. `effects` lends Effects, a Script and a Query too: a Chart gives such a
 * slot its input and routes on its outcome, and it cannot change the function. `gates` lends Gate
 * slots (`gate({ … })`), each with its Hooks and its look, by slot name: the door refuses a Chart
 * that invokes one whose `delivers` names an event that is not in the Chart's `events`.
 * `gate: true` lends the Gate, so that a Chart can wait for an answer from outside the run.
 * `fail: true` lends the Part that fails the run, so that a Chart can end its run as a Failure
 * (ADR-0073): the Machine decides which ends a Chart can choose. A Chart can use no other part. */
export type Lends = {
  agents?: string[];
  effects?: string[];
  machines?: string[];
  gates?: string[];
  guards?: string[];
  actions?: string[];
  delays?: string[];
  gate?: boolean;
  fail?: boolean;
};

/**
 * What an Open body declares: the parts that it lends a Chart, what the Agents of a Chart can
 * have, and the limits of a Chart. Give it to {@link openBody}, and to `chartSchemaFor` for the
 * pick of a planner.
 *
 * @see docs/concepts/charts.md
 */
export type OpenBodyDeclaration = {
  /** The parts that a Chart can use. */
  lends: Lends;
  /** What the Agents that a Chart adds can have: a model from `models`, and a Workspace access
   * from `workspace`. With no model, a Chart cannot add an Agent. */
  allows: { models: string[]; workspace: WorkspaceAccess[] };
  /** The limits of one Chart. */
  ceilings: Ceilings;
};

/** The implementations of the lent names, resolved on the wrapper's setup at createMachine. */
export type LentParts = {
  actors: Record<string, UnknownActorLogic>;
  guards: Record<string, unknown>;
  actions: Record<string, unknown>;
  delays: Record<string, unknown>;
};

/** The brand an Open body slot carries, as `definition` marks an Agent slot (ADR-0049). */
export type OpenBodySlot = { readonly openBody: OpenBodyDeclaration };

/** The logic `openBody()` returns: actor logic that carries the brand. */
export type OpenBodyLogic = UnknownActorLogic & OpenBodySlot;

/** The four actions every Chart has; every other action `type` is lent. */
export const GENERIC_ACTIONS = ["set", "append", "increment", "clear"] as const;

const LEND_KINDS = ["agents", "effects", "machines", "gates", "guards", "actions", "delays"] as const;
const WORKSPACE: readonly WorkspaceAccess[] = ["write", "read", "none"];
const CEILING_KEYS = ["turns", "wallClock", "transitions", "fanOut", "size"] as const;
const DURATION = /^(\d+(\.\d+)?)(s|m|h)$/;
/** The longest wall clock an Open body arms as one timer: Node clamps a longer one to 1 ms. */
const MAX_WALL_CLOCK_MS = 2_147_483_647;
/** A name a Chart's grammar reads as its own, so a lent part by that name would be shadowed. */
const reservedName = (kind: (typeof LEND_KINDS)[number], v: string): string | undefined => {
  if (v.includes(".")) return `"${v}" holds a dot; a lent name is a slot key, and dotted names are jr2's and xstate's`;
  if ((kind === "agents" || kind === "effects" || kind === "machines" || kind === "gates") && v === "gate")
    return `"gate" is the kit's Gate; lend a slot of another name`;
  if ((kind === "agents" || kind === "effects" || kind === "machines" || kind === "gates") && v === "fail")
    return `"fail" is the kit's Part that fails the run, lent as \`fail: true\`; lend a slot of another name`;
  if (kind === "actions" && (GENERIC_ACTIONS as readonly string[]).includes(v))
    return `"${v}" is a generic action every Chart has; lend an action of another name`;
  if (kind === "delays" && /^(0|[1-9][0-9]*)$/.test(v))
    return `"${v}" reads as a delay of ${v} ms in a Chart; lend a delay by a name that is not an integer`;
  return undefined;
};

/** The milliseconds of a {@link Duration}, or undefined when the text is not a positive one. */
export function durationMs(d: unknown): number | undefined {
  if (typeof d !== "string") return undefined;
  const m = DURATION.exec(d);
  if (!m) return undefined;
  const n = Number.parseFloat(m[1]!);
  if (!(n > 0)) return undefined;
  return m[3] === "h" ? n * 3_600_000 : m[3] === "m" ? n * 60_000 : n * 1000;
}

/**
 * The faults of a declaration, one line each; empty when it is valid. Every list holds distinct
 * non-empty strings, every ceiling is present and positive, `size` is at most 1 MiB, `wallClock`
 * is a Duration (`"90s"`, `"10m"`, `"2h"`), and `allows.workspace` holds Workspace accesses only.
 */
export function declarationFaults(decl: unknown): string[] {
  const faults: string[] = [];
  if (typeof decl !== "object" || decl === null) return ["the declaration is not an object"];
  const d = decl as Partial<Record<keyof OpenBodyDeclaration, unknown>>;
  const list = (where: string, value: unknown, item?: (v: string) => string | undefined): void => {
    if (!Array.isArray(value)) {
      faults.push(`${where}: expected a list of names, found ${JSON.stringify(value)}`);
      return;
    }
    const seen = new Set<string>();
    for (const v of value) {
      if (typeof v !== "string" || v === "") faults.push(`${where}: ${JSON.stringify(v)} is not a name`);
      else if (seen.has(v)) faults.push(`${where}: "${v}" is listed twice`);
      else {
        seen.add(v);
        const fault = item?.(v);
        if (fault) faults.push(`${where}: ${fault}`);
      }
    }
  };
  const lends = d.lends;
  if (typeof lends !== "object" || lends === null) faults.push("lends: expected an object of slot-name lists");
  else {
    for (const key of Object.keys(lends)) {
      if (key === "gate") {
        if (typeof (lends as { gate?: unknown }).gate !== "boolean") {
          faults.push("lends.gate: the kit's Gate is lent whole: true or false");
        }
      } else if (key === "fail") {
        if (typeof (lends as { fail?: unknown }).fail !== "boolean") {
          faults.push("lends.fail: the kit's Part that fails the run is lent whole: true or false");
        }
      } else if (!(LEND_KINDS as readonly string[]).includes(key)) {
        faults.push(`lends.${key}: an Open body lends ${LEND_KINDS.join(", ")}, gate and fail only`);
      }
    }
    for (const kind of LEND_KINDS) {
      const value = (lends as Record<string, unknown>)[kind];
      if (value !== undefined) list(`lends.${kind}`, value, (v) => reservedName(kind, v));
    }
  }
  const allows = d.allows as { models?: unknown; workspace?: unknown } | undefined;
  if (typeof allows !== "object" || allows === null) faults.push("allows: expected { models, workspace }");
  else {
    list("allows.models", allows.models);
    list("allows.workspace", allows.workspace, (v) =>
      (WORKSPACE as readonly string[]).includes(v)
        ? undefined
        : `"${v}" is not a Workspace access (${WORKSPACE.join(", ")})`,
    );
  }
  const ceilings = d.ceilings as Partial<Record<keyof Ceilings, unknown>> | undefined;
  if (typeof ceilings !== "object" || ceilings === null) faults.push(`ceilings: expected ${CEILING_KEYS.join(", ")}`);
  else {
    for (const key of CEILING_KEYS) {
      const v = ceilings[key];
      if (v === undefined) faults.push(`ceilings.${key}: missing; an Open body states every ceiling`);
      else if (key === "wallClock") {
        const ms = durationMs(v);
        if (ms === undefined) {
          faults.push(`ceilings.wallClock: ${JSON.stringify(v)} is not a positive duration (like "90s", "10m", "2h")`);
        } else if (ms > MAX_WALL_CLOCK_MS) {
          faults.push(
            `ceilings.wallClock: ${JSON.stringify(v)} is more than one timer holds (${MAX_WALL_CLOCK_MS} ms, about 596h)`,
          );
        }
      } else if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
        faults.push(`ceilings.${key}: ${JSON.stringify(v)} is not a positive integer`);
      } else if (key === "size" && v > MAX_CHART_SIZE) {
        faults.push(`ceilings.size: ${v} is more than ${MAX_CHART_SIZE} bytes (1 MiB)`);
      }
    }
    for (const key of Object.keys(ceilings)) {
      if (!(CEILING_KEYS as readonly string[]).includes(key)) {
        faults.push(`ceilings.${key}: not a ceiling (${CEILING_KEYS.join(", ")})`);
      }
    }
  }
  for (const key of Object.keys(d)) {
    if (key !== "lends" && key !== "allows" && key !== "ceilings") faults.push(`${key}: not a part of a declaration`);
  }
  return faults;
}

/**
 * The lent Scripts and Queries of each declaration, by name. A declaration is names alone, and the
 * Chart briefing says how a Chart runs a function only where one is lent (ADR-0070). So
 * {@link attachLent} says here what the names are, for the author's declaration and for the frozen copy
 * that the brand holds: the two have one entry.
 */
const lentFunctions = new WeakMap<OpenBodyDeclaration, { names?: ReadonlySet<string> }>();

/** The Scripts and the Queries that a body of this declaration lends, in the order of `lends.effects`.
 * Undefined while no Machine has the body: nothing says then what a lent Effect is. When two
 * Machines have a body of one declaration, a name counts when it is a function in one of them. */
export function lentFunctionsOf(decl: OpenBodyDeclaration): readonly string[] | undefined {
  const names = lentFunctions.get(decl)?.names;
  return names && (decl.lends.effects ?? []).filter((name) => names.has(name));
}

/** A copy of the declaration with every list copied and frozen, so the brand cannot change later. */
export function frozen(decl: OpenBodyDeclaration): OpenBodyDeclaration {
  const lends: Lends = {};
  for (const kind of LEND_KINDS) {
    const v = decl.lends[kind];
    if (v !== undefined) lends[kind] = Object.freeze([...v]) as string[];
  }
  if (decl.lends.gate !== undefined) lends.gate = decl.lends.gate;
  if (decl.lends.fail !== undefined) lends.fail = decl.lends.fail;
  const copy = Object.freeze({
    lends: Object.freeze(lends),
    allows: Object.freeze({
      models: Object.freeze([...decl.allows.models]) as string[],
      workspace: Object.freeze([...decl.allows.workspace]) as WorkspaceAccess[],
    }),
    ceilings: Object.freeze({ ...decl.ceilings }),
  });
  const entry = lentFunctions.get(decl) ?? {};
  lentFunctions.set(decl, entry);
  lentFunctions.set(copy, entry);
  return copy;
}

/** Is this actor logic an Open body slot? A duck test on the brand, like `isAgent`. */
export function isOpenBody(logic: unknown): logic is OpenBodyLogic {
  if (typeof logic !== "object" || logic === null) return false;
  const decl = (logic as { openBody?: unknown }).openBody;
  if (typeof decl !== "object" || decl === null) return false;
  const { lends, allows, ceilings } = decl as Partial<OpenBodyDeclaration>;
  return typeof lends === "object" && typeof allows === "object" && typeof ceilings === "object";
}

/** The declaration an Open body slot carries. */
export function openBodyDeclarationOf(logic: OpenBodyLogic): OpenBodyDeclaration {
  return logic.openBody;
}

/** The copier an Open body slot carries, as an Open Effect carries its binder (effects/open-effect.ts): the
 * maker of the actor writes it, so this folder copies a slot and does not import the maker. The key is
 * `Symbol.for`, so a second copy of this module reads it, and the property is enumerable as the brand
 * is, so what keeps the brand keeps the copier. */
const COPY: unique symbol = Symbol.for("jr2.openBody.copy");

/** Put the copier on an Open body slot: a function that makes the slot again, with no lent set. */
export function attachCopier(logic: OpenBodyLogic, copy: () => OpenBodyLogic): void {
  Object.assign(logic, { [COPY]: copy });
}

/**
 * A new Open body slot with the same declaration and options: what `customize()` stamps a retuned
 * lent set on, so the Machine it was given keeps its own (ADR-0049: two customizations of one
 * import are two Machines).
 */
export function copyOpenBody(logic: OpenBodyLogic): OpenBodyLogic {
  const copy = (logic as { [COPY]?: () => OpenBodyLogic })[COPY];
  if (copy === undefined) throw new Error("an Open body slot is made by openBody(), and this one is not");
  return copy();
}

// Keyed on the logic object, as the vocabulary is keyed on a Machine's config: `customize` and the
// host's per-run `provide` rebuild the actors map, and a WeakMap keeps the logic bit-identical.
const lentSets = new WeakMap<object, LentParts>();

/** Stamp the resolved lent set on an Open body slot. `jr2Setup` calls it at createMachine, and
 * again after a `customize` retunes a lent slot. */
export function attachLent(logic: OpenBodyLogic, lent: LentParts): void {
  lentSets.set(logic, lent);
  const decl = openBodyDeclarationOf(logic);
  const entry = lentFunctions.get(decl);
  if (entry === undefined) return;
  const functions = (decl.lends.effects ?? []).filter((name) => functionOf(lent.actors[name]) !== undefined);
  entry.names = new Set([...(entry.names ?? []), ...functions]);
}

/** The lent set stamped on an Open body slot; undefined before `jr2Setup` resolved it. */
export function lentOf(logic: OpenBodyLogic): LentParts | undefined {
  return lentSets.get(logic);
}

/** What an Open body is invoked with: the Chart, by text or by name, and its `input` (the rest). */
export type OpenBodyInput = { chart: string | { name: string } } & Record<string, unknown>;

/**
 * The output of an Open body. Route on `outcome` in the `onDone` of the state that invokes it:
 *
 * - `done`: the Chart got to a final state. `output` is the output of the Chart.
 * - `refused`: the door refused the Chart. `report` has one line for each problem. Give it to the
 *   Agent that wrote the Chart, so that it can send a corrected one.
 * - `ceiling`: the Chart got to a ceiling, and the Open body stopped it. `ceiling` names it.
 *
 * @see docs/concepts/charts.md
 */
export type OpenBodyOutput =
  | { outcome: "done"; output: unknown }
  | { outcome: "refused"; report: string[] }
  | { outcome: "ceiling"; ceiling: keyof Ceilings; detail: string };

/** The lent names of a declaration, by the implementation map each resolves in. */
function lentNames(decl: OpenBodyDeclaration) {
  return {
    actors: [
      ...(decl.lends.agents ?? []),
      ...(decl.lends.effects ?? []),
      ...(decl.lends.machines ?? []),
      ...(decl.lends.gates ?? []),
    ],
    guards: [...(decl.lends.guards ?? [])],
    actions: [...(decl.lends.actions ?? [])],
    delays: [...(decl.lends.delays ?? [])],
  };
}

export type Implementations = {
  actors?: Record<string, unknown>;
  guards?: Record<string, unknown>;
  actions?: Record<string, unknown>;
  delays?: Record<string, unknown>;
};

/**
 * The lent set of a declaration, read off a Machine's implementations by the lent names. A name the
 * Machine does not implement is left out, so the door refuses a Chart that uses it.
 */
export function lentIn(impl: Implementations, decl: OpenBodyDeclaration): LentParts {
  const names = lentNames(decl);
  const pick = <T>(from: Record<string, unknown> | undefined, keys: string[]) =>
    Object.fromEntries(keys.filter((k) => from?.[k] !== undefined).map((k) => [k, from![k]])) as Record<string, T>;
  return {
    actors: pick<UnknownActorLogic>(impl.actors, names.actors),
    guards: pick(impl.guards, names.guards),
    actions: pick(impl.actions, names.actions),
    delays: pick(impl.delays, names.delays),
  };
}

/** Every Open body slot a Machine declares, in `actors` order. */
export function openBodiesOf(machine: AnyStateMachine): Array<{ slot: string; logic: OpenBodyLogic }> {
  const actors = (machine.implementations?.actors ?? {}) as Record<string, unknown>;
  return Object.entries(actors).flatMap(([slot, logic]) => (isOpenBody(logic) ? [{ slot, logic }] : []));
}
