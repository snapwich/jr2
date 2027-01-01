// The Chart (ADR-0070): a Machine written as data alone, and the door that admits one.
//
// A Chart's text is a TOML document. Its parsed data is xstate's own JSON-serializable config with
// every guard, action and delay named and every `invoke.src` a slot name. It carries no function,
// no import, no secret name, no url, no argv, no image and no Repo. It MINTS its states, its events
// and its own Agents; it BORROWS every other part by slot name from the Open body it binds
// (open-body.ts). So authority is a constant the door checks, and data flows only through
// references: a placeholder `{{context.ticket}}` or an object `{ "$ref": "event.notes" }`, a path
// lookup that jr2's own code performs. There is no evaluation, no operator and no call, and the
// roots are `context`, `event` and `input` only.
//
// TOML, because each table header is an absolute path: a model that writes a long Chart has no
// closing braces to count, and a parse error names a line and a column.
//
// The door is static and mandatory, because xstate refuses nothing: an un-lent `src` kills the
// Chart wrapper, an unknown action is ignored, an unknown delay fires at once, and an unguarded `always`
// cycle exhausts the heap. A Chart with no way to an end holds its run to the wall clock. `admitChart` checks, in this order: (1) the text (a string, its size,
// the TOML parse, the values TOML has and JSON does not), (2) the grammar, (3) the names, (4) the
// events, (5) the minted Agents, (6) the structure, (7) the dataflow and (8) the lent input
// shapes. Each refusal is one line that starts with the path in the Chart, so an author (or a
// planner Agent, which reads the report as its answer) can find and fix it.
//
// This module is socket-free. It builds a Machine once, as the last check: a trial `compileChart`
// (compile.ts), so that `jr2Setup`'s own refusals and load warnings are lines of the same report.

import { createHash } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { defineEvent, type EventAudience, type EventDef } from "../turns/define-event.ts";
import type { AgentDefinition, ThinkingLevel, WorkspaceAccess } from "../turns/agent.ts";
import {
  COMMIT_ID_FORM,
  echoedValue,
  inputKeysOf,
  inputShapeOf,
  isCommitId,
  isEffect,
  echoed,
  oneOfHolds,
  worktreePathParts,
  type InputShape,
} from "../effects/effect.ts";
import { functionOf, keysUnknown } from "../effects/function-effect.ts";
import { FAILURE_GUARD } from "../turns/fail.ts";
import { isGateSlot } from "../authoring/gate.ts";
import {
  durationMs,
  MAX_CHART_SIZE,
  GENERIC_ACTIONS,
  lentFunctionsOf,
  type LentParts,
  type OpenBodyDeclaration,
} from "../authoring/open-body.ts";
import { SENT_BY } from "../turns/party.ts";
import { loadWarningsOf } from "../turns/vocabulary.ts";
import { READY_GUARD, RETURNED_GUARD, compileChart, slotFolderFault } from "./compile.ts";
import {
  PLACEHOLDER,
  referenceFault,
  FORBIDDEN_SEGMENTS,
  pathFault,
  indexFault,
  pathSegments,
  referencesOf,
  isRef,
  wholeRefOf,
} from "./references.ts";

// --- The text -------------------------------------------------------------------------------------

/** Plain JSON. */
export type ChartJson = string | number | boolean | null | ChartJson[] | { [key: string]: ChartJson };

/**
 * A value whose strings may hold `{{<root>.<path>}}` placeholders and whose objects may be
 * `{ "$ref": "<root>.<path>" }`. Resolved by {@link resolveReferences} at invoke time.
 */
export type ChartValue = ChartJson;

/** A guard: a lent guard by name, with or without params, `jr2.sentBy`, `jr2.failure`, `jr2.ready`,
 * `jr2.returned`, or `not`/`and`/`or`. */
export type ChartGuard =
  | string
  | { type: string; params?: ChartValue }
  | { not: ChartGuard }
  | { and: ChartGuard[] }
  | { or: ChartGuard[] };

/**
 * An action. The four generic ones write the run's context at `path`, a context path WITHOUT the
 * `context.` root (`"round"`, `"ticket.notes"`, `"items.0"`); every other `type` is a lent action.
 */
export type ChartAction =
  | { type: "set"; path: string; from: ChartValue }
  | { type: "append"; path: string; from: ChartValue }
  | { type: "increment"; path: string; by?: number }
  | { type: "clear"; path: string }
  | { type: string; params?: ChartValue };

/** A transition: a target alone, or the object form. */
export type ChartTransition =
  | string
  | {
      target?: string | string[];
      guard?: ChartGuard;
      actions?: ChartAction[];
      reenter?: boolean;
      description?: string;
    };

/** One transition or a list, in xstate's order. */
export type ChartTransitions = ChartTransition | ChartTransition[];

/** An invoke: a lent Agent, Effect or Machine, a minted Agent, or the kit's `gate` or `fail`. */
export type ChartInvoke = {
  src: string;
  id?: string;
  input?: ChartValue;
  onDone?: ChartTransitions;
  onError?: ChartTransitions;
};

/** A state node. It has no `output`: the Chart's own `output`, at its root, is what a Chart
 * outputs (a Chart has no state `onDone` to read a state's). */
export type ChartState = {
  type?: "atomic" | "compound" | "parallel" | "final" | "history";
  initial?: string;
  states?: Record<string, ChartState>;
  history?: "shallow" | "deep";
  invoke?: ChartInvoke | ChartInvoke[];
  on?: Record<string, ChartTransitions>;
  always?: ChartTransitions;
  after?: Record<string, ChartTransitions>;
  entry?: ChartAction[];
  exit?: ChartAction[];
  meta?: ChartJson;
  tags?: string[];
  description?: string;
};

/** An event a Chart mints: its payload is a JSON Schema object, built into zod at admission. */
export type ChartEvent = { description?: string; input: Record<string, unknown>; audience?: EventAudience };

/** An Agent a Chart mints: the plain fields of an Agent definition (ADR-0049). */
export type ChartAgent = {
  model: string;
  instructions: string;
  description?: string;
  thinkingLevel?: ThinkingLevel;
  workspace?: WorkspaceAccess;
};

/** A Chart's data: its TOML text, parsed (ADR-0070). Every key here is the whole grammar: the door
 * refuses any other. */
export type ParsedChart = {
  version?: 1;
  /** The machine id. Default: the Open body's slot key. A `#` target needs it. */
  id?: string;
  /** The initial context: plain JSON, no references. */
  context?: Record<string, ChartJson>;
  events?: Record<string, ChartEvent>;
  agents?: Record<string, ChartAgent>;
  initial: string;
  states: Record<string, ChartState>;
  /** The Chart's output, resolved when the Chart is done. */
  output?: ChartValue;
};

/** The mechanism events a Chart may handle by name (ADR-0011): jr2 delivers them, no def declares them. */
const MECHANISM_EVENTS: Record<string, { fields: Record<string, boolean> }> = {
  "agent.fault": { fields: { type: true, instanceId: true, reason: true } },
  "workspace.lost": { fields: { type: true, reason: false, message: false } },
};

/** The keys an Agent invoke's input may carry (ADR-0057's Frame and Dials, and the stub tier's
 * placement; see {@link checkAgentInput}). */
const AGENT_INPUT_KEYS = ["prompt", "cwd", "continue", "model", "thinkingLevel"] as const;

/**
 * The Chart briefing (ADR-0070): jr2's text on how a Chart runs, for whoever writes one. It is the
 * description of a Chart field (`chartSchema`, `chartSchemaFor`), so it rides a pick's tool
 * parameters; it is the root description of `GET /workflows/<wrapper>/chart-schema`; and the
 * surface marks a pick whose parameter is a Chart with it, so the Harness says it in the Turn part
 * when that pick is Allowed (`AgentSurfaceView`). It is one rule a line, and each rule is a fault a
 * measured planner made without it. It names no task and no pick, and it shows no whole Chart: a
 * rule shows the pattern of one table header or one key (the instrument copies what it is shown).
 */
export const CHART_BRIEFING = chartBriefing();

/**
 * The Chart briefing for one body: the sentence on where an Agent comes from names the lent
 * Agents, and a body that allows no model has no `[agents]` to speak of.
 */
export function chartBriefing(narrow?: Narrow): string {
  const lent = narrow?.lentAgents.length ? ` (${narrow.lentAgents.map((n) => `\`${n}\``).join(", ")})` : "";
  const mints = narrow !== undefined && narrow.models.length === 0;
  const gate = narrow?.gate
    ? [
        '`src = "gate"` is the kit\'s Gate: the Chart waits there for an outside answer (a human, a webhook), ' +
          'one of its `events` with `audience = "external"`, not an Agent\'s Turn.',
      ]
    : [];
  const fail = narrow?.fail
    ? [
        '`src = "fail"` with `reason` in `[states.<state>.invoke.input]` ends the run as a Failure: work that did not ' +
          `succeed, with the reason for a person; an \`onError\` with \`guard = "${FAILURE_GUARD}"\` catches it. A final state means done.`,
      ]
    : [];
  // A declaration is names alone, so this says "a lent Effect that cuts".
  const cut =
    narrow === undefined || narrow.lendsEffects
      ? [
          "In a Workspace with Repo Slots, work happens in a Worktree. A lent Effect that cuts one takes " +
            '`path = "/work/<slot>/<name>"` and `branch = "<branch>"` in `[states.<state>.invoke.input]`: `<name>` is ' +
            "one folder name that you choose, and it is not the branch. The Open body sets the cut's `expect`, so its input has no `expect`.",
          "Give the cut's `onDone` two edges, as two `[[states.<state>.invoke.onDone]]` entries: " +
            `\`guard = "${READY_GUARD}"\` on the one that goes on, and one with no guard for a refused cut.`,
          "Then write that same literal path as `cwd` in an Agent's `input` and as `worktree` in an Effect's " +
            "`input`: each Turn and each Effect there must say where it works. The slot's folder `/work/<slot>` is " +
            "not a Worktree.",
        ]
      : [];
  // Only where the body lends a function: the rules name what a cut or a command does not have. While
  // no Machine has the body, nothing says what its lent Effects are.
  const known = narrow?.lentFunctions?.map((n) => `\`${n}\``).join(", ");
  const functions =
    narrow === undefined || (narrow.lentFunctions?.length ?? narrow.lentEffects.length) > 0
      ? [
          'A state runs a lent Script or a lent Query with `[states.<state>.invoke]` setting `src = "<name>"`, its lent ' +
            `name${known ? ` (${known})` : ""}, and \`[states.<state>.invoke.input]\` setting each key that it takes. A \`sha\` is a full commit id.`,
          "It ends by itself. Give its `onDone` two edges, as two `[[states.<state>.invoke.onDone]]` entries: " +
            `\`guard = "${RETURNED_GUARD}"\` on the one that goes on, and one with no guard for each other outcome.`,
          'On its `onDone`, `"{{event.output}}"` is its whole output. `outcome` in it is `returned` (with `value`), ' +
            "`threw` or `invalid` (with `message`), `timeout`, or `unknown` (with `reason`). A reference takes it " +
            "whole: a path below `event.output` is refused.",
        ]
      : [];
  const agents = mints
    ? `A state runs an Agent with \`[states.<state>.invoke]\` setting \`src = "<name>"\` and ` +
      '`[states.<state>.invoke.input]` setting `prompt = "..."`: ' +
      `\`src\` is a lent Agent's name${lent}. This Chart mints no Agent of its own: there is no \`[agents]\`.`
    : `A state runs an Agent with \`[states.<state>.invoke]\` setting \`src = "<name>"\` and ` +
      '`[states.<state>.invoke.input]` setting `prompt = "..."`: ' +
      `\`src\` is a lent Agent's name${lent} or the \`<slot>\` of an \`[agents.<slot>]\` table; a lent Agent needs no entry in \`[agents]\`, which mints new ones.`;
  // One rule a line (ADR-0070).
  const rules = [
    "Give the Chart as a TOML document (a string). Always use `[dotted.tables]` and `[[arrays.of.tables]]` rather than mixing inline tables `{ ... }` with dotted headers, and never redefine a table.",
    'Set top-level `initial = "<state>"` before any `[table]` header.',
    agents,
    ...gate,
    ...fail,
    ...cut,
    ...functions,
    "An Agent's Turn ends only when it picks one of the Chart's `events`. Declare each pick under " +
      '`[events.<event>.input]` with `type = "object"`, `required = ["<field>"]`, and ' +
      '`[events.<event>.input.properties.<field>]` with `type = "string"` (or another JSON Schema type).',
    "Put each field of a pick that the Chart reads in that event's `required`: a field not in `required` may be absent.",
    'Handle each pick under `[states.<state>.on.<event>]` with `target = "<next>"` (or on a state above it). ' +
      "An Agent's invoke never settles: its `onDone` never fires.",
    'A value is a reference (always quoted as a TOML string): `"{{input.<key>}}"` (the Chart\'s input), ' +
      '`"{{context.<path>}}"`, or `"{{event.<field>}}"` on a transition for the pick it handles.',
    "Keep what a pick says with an array-of-tables entry `[[states.<state>.on.<event>.actions]]` setting " +
      '`type = "set"`, `path = "<path>"` (no `context.` prefix), and `from = "{{event.<field>}}"`, then read it back as `"{{context.<path>}}"`.',
    'The Chart ends at a state `[states.<final>]` with `type = "final"`. Its `[output]` table is at the root of the Chart (never on a state), and is resolved from `context` then.',
    "A cycle between states needs a guard on one of its edges.",
  ];
  return [
    `A Chart is a workflow written in TOML: states, the events its Agents pick${mints ? "" : ", and the Agents it mints"}.`,
    ...rules.map((rule) => `- ${rule}`),
  ].join("\n");
}

/** A Turn's placement (ADR-0057's `AgentTurnPlacement`): never the Chart's to name. The Open body
 * places each Turn its Chart starts from its own input (compile.ts `PLACEMENT_KEYS`). */
const PLACEMENT_INPUT_KEYS = ["endpoint", "sandbox"] as const;
const THINKING: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

/** The guards of the kit that take no params (ADR-0070): each is a predicate, and gives no capability. */
const KIT_GUARDS = [FAILURE_GUARD, READY_GUARD, RETURNED_GUARD] as const;
const isKitGuard = (name: string): boolean => (KIT_GUARDS as readonly string[]).includes(name);

/** A name: an xstate event type, a state key, a slot key. No dot (xstate's delimiter), no `#`. */
const NAME = /^[A-Za-z0-9_-]+$/;

// --- The grammar ----------------------------------------------------------------------------------

/** What a narrowed grammar fixes as enums (ADR-0070: the grammar with the Chart wrapper's names). */
type Narrow = {
  srcs: string[];
  lentAgents: string[];
  lentEffects: string[];
  /** The lent Effects that are a Script or a Query, or undefined while no Machine has the body. */
  lentFunctions: readonly string[] | undefined;
  lendsEffects: boolean;
  lendsMachines: boolean;
  /** Does the body lend an actor that settles (an Effect or a Machine)? Only such an invoke has an
   * `onDone`: an Agent's Turn and a Gate never settle. */
  settles: boolean;
  gate: boolean;
  fail: boolean;
  guards: string[];
  actions: string[];
  delays: string[];
  models: string[];
  workspace: string[];
};

const enumOf = (values: string[]): z.ZodType<string> =>
  values.length ? (z.enum(values as [string, ...string[]]) as unknown as z.ZodType<string>) : z.never();

/** Why a value is not plain JSON, or undefined when it is. One walk with an explicit stack; the
 * raw-JSON check ({@link jsonFaults}) bounds the depth before the grammar reads a value. */
function jsonValueFault(value: unknown): string | undefined {
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v === "string" || typeof v === "boolean") continue;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return `${v} is not a JSON number`;
      continue;
    }
    // A loop, not a spread: a spread of a long list exceeds the call's argument limit.
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
      continue;
    }
    if (typeof v === "object") {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null)
        return "expected a JSON value: an object here is not plain data";
      for (const x of Object.values(v)) stack.push(x);
      continue;
    }
    return `expected a JSON value, received ${typeof v}`;
  }
  return undefined;
}

/**
 * Any JSON value. Its JSON Schema is `{}`: an editor shows no recursive union of the six JSON types
 * at each value of the grammar, and the zod check still refuses what is not JSON.
 */
const jsonValue = (): z.ZodType<unknown> =>
  z.unknown().superRefine((v, ctx) => {
    const fault = jsonValueFault(v);
    if (fault) ctx.addIssue({ code: "custom", message: fault, input: v });
  });

/** The line for a key that is not in the Chart grammar where it is written. */
const NOT_IN_GRAMMAR = "this key is not in the Chart grammar here";

/**
 * A strict object of the grammar, with keys (`passed`) that its JSON Schema does not show: zod
 * checks each such key with its own schema and passes it on, so that the door refuses it with its
 * own line, in one report with every other fault (ADR-0070). A measured lure (a state `output`)
 * does not stop the check at the grammar, before the door's other lines. Any other key is refused,
 * as a strict object refuses it, and the JSON Schema is closed (`additionalProperties: false`), so
 * that an editor marks such a key in a Chart file.
 */
function passingObject<S extends z.ZodRawShape>(shape: S, passed: Record<string, z.ZodType>) {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  return z
    .looseObject(shape)
    .superRefine(
      (value, ctx) => {
        if (!isRecord(value)) return;
        const unknown: string[] = [];
        for (const key of Object.keys(value)) {
          if (Object.hasOwn(shape, key)) continue;
          const schema = Object.hasOwn(passed, key) ? passed[key] : undefined;
          if (!schema) {
            unknown.push(key);
            continue;
          }
          const checked = schema.safeParse(value[key]);
          if (checked.success) continue;
          for (const issue of checked.error.issues) {
            ctx.addIssue({ ...issue, path: [key, ...issue.path] } as Parameters<typeof ctx.addIssue>[0]);
          }
        }
        if (unknown.length) {
          ctx.addIssue({ code: "unrecognized_keys", keys: unknown, input: value, message: NOT_IN_GRAMMAR });
        }
      },
      // Also where a field of the shape is refused: a strict object reports both.
      { when: (payload) => isRecord(payload.value) },
    )
    .meta({ additionalProperties: false as never });
}

/** Check a value's placeholders and `$ref` objects, adding an issue per fault at its path. */
function referenceIssues(value: unknown, ctx: z.RefinementCtx, path: PropertyKey[]): void {
  if (typeof value === "string") {
    for (const m of value.matchAll(PLACEHOLDER)) {
      const fault = referenceFault(m[1]!.trim());
      if (fault) ctx.addIssue({ code: "custom", path, message: fault });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => referenceIssues(v, ctx, [...path, i]));
    return;
  }
  if (typeof value === "object" && value !== null) {
    if ("$ref" in value) {
      const keys = Object.keys(value);
      const ref = (value as { $ref: unknown }).$ref;
      if (keys.length !== 1) {
        ctx.addIssue({ code: "custom", path, message: "a `$ref` object holds the key `$ref` alone" });
      } else if (typeof ref !== "string") {
        ctx.addIssue({ code: "custom", path: [...path, "$ref"], message: "a `$ref` is a reference path, as a string" });
      } else {
        const fault = referenceFault(ref);
        if (fault) ctx.addIssue({ code: "custom", path: [...path, "$ref"], message: fault });
      }
      return;
    }
    for (const [k, v] of Object.entries(value)) referenceIssues(v, ctx, [...path, k]);
  }
}

/** The deepest a Chart's data may nest (tables, objects and lists): zod and the canonical form recurse. */
const MAX_JSON_DEPTH = 64;

/**
 * The faults of a Chart's parsed data that zod cannot report: nesting deeper than
 * {@link MAX_JSON_DEPTH} (zod's walk would overflow the stack) and a key that reaches the
 * prototype (`__proto__`, which zod drops with no message, `constructor` and `prototype`). One
 * walk with an explicit stack, so no text can overflow it; at most a few lines.
 */
export function jsonFaults(value: unknown): Array<{ path: PropertyKey[]; message: string }> {
  const out: Array<{ path: PropertyKey[]; message: string }> = [];
  const stack: Array<{ v: unknown; path: PropertyKey[] }> = [{ v: value, path: [] }];
  while (stack.length && out.length < 8) {
    const { v, path } = stack.pop()!;
    if (typeof v !== "object" || v === null) continue;
    if (path.length >= MAX_JSON_DEPTH) {
      out.push({ path, message: `the text nests deeper than ${MAX_JSON_DEPTH} objects and lists here` });
      continue;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => stack.push({ v: x, path: [...path, i] }));
      continue;
    }
    for (const key of Object.keys(v)) {
      if (FORBIDDEN_SEGMENTS.has(key)) {
        out.push({ path: [...path, key], message: `a key named "${key}" is refused anywhere in a Chart` });
        continue;
      }
      stack.push({ v: (v as Record<string, unknown>)[key], path: [...path, key] });
    }
  }
  return out;
}

/**
 * The prefix of the grammar's JSON Schema ids (`$defs` keys): a schema that holds the grammar
 * beside one of the author's own never meets a duplicate id.
 */
const ID_PREFIX = "jr2.";

/**
 * The Chart grammar over a Chart's parsed data: broad (no `narrow`), the check of `admitChart`; or
 * narrowed to one Open body, the JSON Schema of `GET /workflows/<wrapper>/chart-schema`, whose
 * lent names, models and Workspace accesses are `enum`s, so that an editor completes them.
 */
function grammar(narrow?: Narrow): z.ZodType<ParsedChart> {
  const name = (what: string) => z.string().regex(NAME, `a ${what} is letters, digits, "_" and "-" only`);
  const template = jsonValue()
    .superRefine((v, ctx) => referenceIssues(v, ctx, []))
    .describe(
      'JSON. A string may hold placeholders like "{{context.ticket.title}}", and an object { "$ref": "event.notes" } ' +
        "is replaced by the value. The roots are context, event and input; a reference is a path, never an expression.",
    );
  // Plain data: a `{{` or a `$ref` in it is never resolved, as in any value a reference inserts.
  const plain = jsonValue();
  const contextPath = z
    .string()
    .superRefine((p, ctx) => {
      const fault = pathFault(p) ?? indexFault(p);
      if (fault) ctx.addIssue({ code: "custom", message: fault });
    })
    .describe('A context path without the "context." root, like "round" or "ticket.notes".');

  // `jr2.sentBy` is the kit's routing guard (ADR-0015), and each of KIT_GUARDS a test of the kit:
  // every Chart has them, and none is lent. A narrowed grammar has the
  // arm of a lent guard with params only where the body lends a guard: a reader sees only what it
  // can use.
  const sentByArm = z.strictObject({ type: z.literal(SENT_BY), params: z.strictObject({ id: z.string() }) });
  const failureArm = z.strictObject({ type: z.enum(KIT_GUARDS) });
  const lentGuardName = narrow
    ? enumOf([...narrow.guards, ...KIT_GUARDS])
    : z.string().refine((t) => t !== SENT_BY, { message: `"${SENT_BY}" takes params { id }` });
  const paramGuardName = narrow
    ? enumOf(narrow.guards)
    : z
        .string()
        .refine((t) => t !== SENT_BY, { message: `"${SENT_BY}" takes params { id }` })
        .refine((t) => !isKitGuard(t), { message: "that guard takes no params" });
  const kitGuardsText = KIT_GUARDS.map((g) => `\`${g}\``).join(", ");
  const lendsGuards = narrow === undefined || narrow.guards.length > 0;
  const guard: z.ZodType<ChartGuard> = z
    .union([
      lentGuardName,
      sentByArm,
      failureArm,
      ...(lendsGuards ? [z.strictObject({ type: paramGuardName, params: template.optional() })] : []),
      z.strictObject({
        get not() {
          return guard;
        },
      }),
      z.strictObject({
        get and() {
          return z.array(guard).min(1);
        },
      }),
      z.strictObject({
        get or() {
          return z.array(guard).min(1);
        },
      }),
    ])
    .meta({
      id: `${ID_PREFIX}ChartGuard`,
      description: lendsGuards
        ? `A lent guard by name, \`jr2.sentBy\`, ${kitGuardsText}, or not/and/or of guards.`
        : `\`jr2.sentBy\`, ${kitGuardsText}, or not/and/or of guards.`,
    }) as never;

  const lentActionName = narrow
    ? enumOf(narrow.actions)
    : z.string().refine((t) => !(GENERIC_ACTIONS as readonly string[]).includes(t), {
        message: "a generic action takes its own fields",
      });
  const lendsActions = narrow === undefined || narrow.actions.length > 0;
  const action: z.ZodType<ChartAction> = z
    .union([
      z.strictObject({ type: z.literal("set"), path: contextPath, from: template }),
      z.strictObject({ type: z.literal("append"), path: contextPath, from: template }),
      z.strictObject({ type: z.literal("increment"), path: contextPath, by: z.number().int().optional() }),
      z.strictObject({ type: z.literal("clear"), path: contextPath }),
      ...(lendsActions ? [z.strictObject({ type: lentActionName, params: template.optional() })] : []),
    ])
    .meta({
      id: `${ID_PREFIX}ChartAction`,
      description: lendsActions
        ? "A generic action (set, append, increment, clear) or a lent one."
        : "A generic action: set, append, increment or clear.",
    }) as never;

  const target = z.string().min(1);
  const transition: z.ZodType<ChartTransition> = z
    .union([
      target,
      z.strictObject({
        target: z.union([target, z.array(target).min(1)]).optional(),
        guard: guard.optional(),
        actions: z.array(action).optional(),
        reenter: z.boolean().optional(),
        description: z.string().optional(),
      }),
    ])
    .meta({
      id: `${ID_PREFIX}ChartTransition`,
      description: 'A target ("sibling", ".child", "#<chart id>.a.b"), or { target, guard, actions }.',
    }) as never;
  const transitions = z.union([transition, z.array(transition)]);

  const mints = narrow === undefined || narrow.models.length > 0;
  const src = narrow
    ? mints
      ? z.union([enumOf(narrow.srcs), z.string().describe("A minted Agent: a key of this Chart's own `agents`.")])
      : enumOf(narrow.srcs)
    : z.string();
  // A narrowed grammar names only the kinds the body lends: a reader sees only what it can use.
  const lentKinds = narrow
    ? [
        ...(narrow.lentAgents.length ? ["Agent"] : []),
        ...(narrow.lendsEffects ? ["Effect"] : []),
        ...(narrow.lendsMachines ? ["Machine"] : []),
      ]
    : ["Agent", "Effect", "Machine"];
  const orList = (items: string[]): string =>
    items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
  const srcText = narrow
    ? [
        ...(lentKinds.length ? [`A lent ${orList(lentKinds)} by its name`] : []),
        ...(narrow.gate ? ["the kit's `gate` (waits for an outside answer: a human, a webhook)"] : []),
        ...(narrow.fail ? ["the kit's `fail` (ends the run as a Failure, with `input: { reason }`)"] : []),
        ...(mints ? ["a key of this Chart's `agents`"] : []),
      ]
    : [
        "A lent Agent, Effect or Machine by its name",
        "the kit's `gate` (waits for an outside answer: a human, a webhook) or `fail` (ends the run as a Failure, " +
          "with `input: { reason }`) where the body lends it",
        "a key of this Chart's `agents`",
      ];
  const capital = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
  const srcDescription = capital(
    srcText.length === 1 ? `${srcText[0]}.` : `${srcText.slice(0, -1).join("; ")}; or ${srcText[srcText.length - 1]}.`,
  );
  const settling = [
    ...(lentKinds.includes("Effect") ? ["an Effect"] : []),
    ...(lentKinds.includes("Machine") ? ["a Machine"] : []),
  ];
  const inputText = [
    ...(lentKinds.includes("Agent") || mints ? ["An Agent takes `{ prompt }`"] : []),
    ...(settling.length ? [`${settling.join(" or ")} takes its own input`] : []),
    ...(narrow?.fail ? ["`fail` takes `{ reason }`"] : []),
  ];
  // Only an Effect or a Machine settles: a narrowed grammar shows `onDone` only under a body that
  // lends one. The broad grammar takes an `onDone` on every invoke, and the door says whether it can
  // run (an Agent's Turn never settles).
  const settles = narrow === undefined || narrow.settles;
  const transitionsOnDone = transitions
    .optional()
    .describe("For an Effect or a Machine that settles. Never for an Agent: its Turn ends by a pick, handled in `on`.");
  const invoke = z
    .strictObject({
      src: src.describe(srcDescription),
      id: name("invoke id").optional(),
      input: template
        .optional()
        .describe(inputText.length ? `${capital(inputText.join("; "))}.` : "The invoked actor's input."),
      ...(settles ? { onDone: transitionsOnDone } : {}),
      onError: transitions.optional(),
    })
    .meta({ id: `${ID_PREFIX}ChartInvoke` });

  // Built only for a narrowed grammar: the broad one is built when this module loads.
  const msKey = () =>
    z
      .string()
      .regex(/^(0|[1-9][0-9]{0,9})$/)
      .describe(`an integer of ms, at most ${MAX_TIMER_MS} (a longer timer fires at once) and the wall clock`);
  const delayKey = narrow
    ? narrow.delays.length
      ? z.union([enumOf(narrow.delays), msKey()])
      : msKey()
    : z
        .string()
        .regex(/^(?:[A-Za-z_][A-Za-z0-9_-]*|0|[1-9][0-9]*)$/, "a delay is a lent delay name or an integer of ms");

  // A state has no `output`: the Chart's own, at its root, is what a Chart outputs. A state
  // `output` is a measured lure, so zod passes it on and the door says where `output` goes.
  const state: z.ZodType<ChartState> = passingObject(
    {
      type: z.enum(["atomic", "compound", "parallel", "final", "history"]).optional(),
      initial: z.string().optional(),
      get states() {
        return z.record(name("state key"), state).optional();
      },
      history: z.enum(["shallow", "deep"]).optional(),
      invoke: z.union([invoke, z.array(invoke)]).optional(),
      on: z.record(z.string(), transitions).optional(),
      always: transitions.optional(),
      after: z.record(delayKey, transitions).optional(),
      entry: z.array(action).optional(),
      exit: z.array(action).optional(),
      meta: plain.optional(),
      tags: z.array(z.string()).optional(),
      description: z.string().optional(),
    },
    { output: template },
  ).meta({
    id: `${ID_PREFIX}ChartState`,
    description: "A state. One that runs an Agent handles, in `on`, the pick that ends its Turn.",
  }) as never;

  const event = z.strictObject({
    description: z.string().optional(),
    input: z
      .looseObject({ type: z.literal("object") })
      .describe(
        "The pick's payload, as a JSON Schema of type object: `properties` are its fields, read as `event.<field>`, " +
          "and a field not in `required` may be absent.",
      ),
    audience: z.enum(["agent", "external", "any"]).optional(),
  });
  const workspaceAccess = narrow === undefined || narrow.workspace.length > 0;
  const agentDef = z.strictObject({
    model: narrow ? enumOf(narrow.models) : z.string().min(1),
    instructions: z.string(),
    description: z.string().optional(),
    thinkingLevel: z.enum(THINKING as [ThinkingLevel, ...ThinkingLevel[]]).optional(),
    ...(workspaceAccess
      ? { workspace: (narrow ? enumOf(narrow.workspace) : z.enum(["write", "read", "none"])).optional() }
      : {}),
  });

  return z
    .strictObject({
      version: z.literal(1).optional(),
      id: name("machine id").optional(),
      context: z.record(z.string(), plain).optional().describe("Initial context: plain data, no references."),
      events: z
        .record(name("event name"), event)
        .optional()
        .describe("Every pick an Agent of this Chart may make, by name; a state handles it in `on`."),
      // A body that allows no model mints nothing, so its grammar has no `agents` at all: a field
      // that no Chart can fill is not shown (the door refuses `agents` there with its own line).
      ...(mints
        ? {
            agents: z
              .record(name("slot key"), agentDef)
              .optional()
              .describe("The Agents this Chart mints. A lent Agent is not listed here: it is invoked by its name."),
          }
        : {}),
      initial: z.string(),
      states: z.record(name("state key"), state),
      output: template
        .optional()
        .describe(
          "The Chart's output, at its root: no state has one. Resolved from `context` when the Chart reaches a final state.",
        ),
    })
    .meta({ description: chartBriefing(narrow) }) as unknown as z.ZodType<ParsedChart>;
}

/** The broad grammar: the check `admitChart` runs over a Chart's parsed data. */
const BROAD_GRAMMAR = grammar();

/**
 * A Chart field: a string, the Chart's TOML text, described by the briefing. The briefing is made at each
 * read, because a planner's pick has its Chart field before the Machine that lends the parts exists.
 */
function chartField(briefing: () => string): z.ZodType<string> {
  const schema = z.string();
  z.globalRegistry.add(schema, {
    get description() {
      return briefing();
    },
  });
  const def = (schema as unknown as { _zod: { def: object } })._zod.def;
  chartSchemaDefs.add(def);
  chartBriefings.set(def, briefing);
  return schema;
}

/** The def of every Chart field: {@link chartSchema} and each {@link chartSchemaFor}. */
const chartSchemaDefs = new WeakSet<object>();
/** The briefing of every Chart field, by def: the text the surface marks a Chart pick with. */
const chartBriefings = new WeakMap<object, () => string>();

// A door field or a pick param that IS this schema is a Chart field: `isChartSchema` tells, and
// jr2 reads a Chart wrapper's one-shot door off it (ADR-0070).
/**
 * A Chart field, as a zod schema: a string that holds a Chart's TOML text. Make a field of the run
 * input of a Chart wrapper this schema, as in `z.object({ topic: z.string(), chart: chartSchema })`.
 * Then a run input can carry a Chart, and the wrapper can keep Charts under names: Chart files in
 * `workflows/<wrapper>/`, and runtime Charts. The schema takes each string; the door checks the
 * text when the Chart binds. For the pick of a planner, use `chartSchemaFor`, whose description
 * names what the Open body lends.
 *
 * @see docs/guides/run-a-chart-by-name.md
 * @see docs/concepts/charts.md
 */
export const chartSchema: z.ZodType<string> = chartField(() => CHART_BRIEFING);

/** Is this schema a Chart field, under `.optional()`, `.nullable()`, `.default()` or a description? */
export function isChartSchema(schema: unknown): boolean {
  return chartBriefingOf(schema) !== undefined;
}

/** The Chart briefing of a Chart field's schema, or undefined for a schema that is no Chart field. */
export function chartBriefingOf(schema: unknown): string | undefined {
  let s = schema as { _zod?: { def?: { innerType?: unknown } } } | undefined;
  for (let i = 0; i < 8 && s?._zod?.def; i++) {
    if (chartSchemaDefs.has(s._zod.def)) return chartBriefings.get(s._zod.def)?.();
    s = s._zod.def.innerType as typeof s;
  }
  return undefined;
}

const narrowedSchemas = new WeakMap<OpenBodyDeclaration, z.ZodType<string>>();

// Either way it is a Chart field (`isChartSchema`), and the door still admits the Chart against
// the lent set the body has at its start. One schema per declaration (ADR-0070).
/**
 * A Chart field for one Open body, as a zod schema: a string that holds a Chart's TOML text. Its
 * description is the Chart briefing for that body, which names the Agents, the Scripts and the
 * Queries that the body lends. Give this function the same declaration object as `openBody`: jr2
 * finds the kind of each lent Effect through it.
 * Make it the parameter of the pick of a planner. The model then gets a string parameter, and the
 * Briefing tells it how to write a Chart and how a Chart runs. Each Chart that the model sends
 * gets to the door, which checks it before it runs; a refusal is the answer to the pick, one line
 * for each fault.
 *
 * @param decl - The declaration of the Open body that the Chart binds.
 * @returns The schema of a Chart field for that Open body.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import { chartSchemaFor, defineEvent, type OpenBodyDeclaration } from "@jr2/orchestrator";
 *
 * const declaration: OpenBodyDeclaration = {
 *   lends: { agents: ["writer"], gate: true },
 *   allows: { models: ["anthropic/claude-haiku-5-5"], workspace: ["none"] },
 *   ceilings: { turns: 12, wallClock: "30m", transitions: 500, fanOut: 2, size: 65536 },
 * };
 *
 * export const runChart = defineEvent({
 *   name: "run_chart",
 *   description: "Run this Chart. Its outcome is the answer to this call.",
 *   input: z.object({ chart: chartSchemaFor(declaration) }),
 * });
 * ```
 *
 * @see docs/guides/let-an-agent-write-a-chart.md
 * @see docs/concepts/charts.md
 */
export function chartSchemaFor(decl: OpenBodyDeclaration): z.ZodType<string> {
  const hit = narrowedSchemas.get(decl);
  if (hit) return hit;
  const schema = chartField(() => chartBriefing(narrowOf(decl)));
  narrowedSchemas.set(decl, schema);
  return schema;
}

/** The names an Open body lends, in each kind, as lists. */
function lendsOf(decl: OpenBodyDeclaration) {
  return {
    agents: decl.lends.agents ?? [],
    effects: decl.lends.effects ?? [],
    machines: decl.lends.machines ?? [],
    gates: decl.lends.gates ?? [],
    guards: decl.lends.guards ?? [],
    actions: decl.lends.actions ?? [],
    delays: decl.lends.delays ?? [],
    gate: decl.lends.gate === true,
    fail: decl.lends.fail === true,
  };
}

/**
 * The Chart grammar as JSON Schema, narrowed to one Open body (ADR-0070): `GET
 * /workflows/<wrapper>/chart-schema`. It is the schema of a Chart's parsed data, which an editor
 * that checks a TOML file against a JSON Schema can read. The lent `src` names, guard, action and
 * delay names, and the allowed models and Workspace accesses are `enum`s, so an editor completes
 * them. Its root description is the Chart briefing.
 */
export function narrowedChartSchema(decl: OpenBodyDeclaration): Record<string, unknown> {
  return z.toJSONSchema(grammar(narrowOf(decl)), { unrepresentable: "any" }) as Record<string, unknown>;
}

/** What one Open body's declaration fixes as enums in the grammar. */
function narrowOf(decl: OpenBodyDeclaration): Narrow {
  const l = lendsOf(decl);
  return {
    srcs: [
      ...l.agents,
      ...l.effects,
      ...l.machines,
      ...l.gates,
      ...(l.gate ? ["gate"] : []),
      ...(l.fail ? ["fail"] : []),
    ],
    lentAgents: l.agents,
    lentEffects: l.effects,
    lentFunctions: lentFunctionsOf(decl),
    lendsEffects: l.effects.length > 0,
    lendsMachines: l.machines.length > 0,
    settles: l.effects.length > 0 || l.machines.length > 0,
    gate: l.gate,
    fail: l.fail,
    guards: l.guards,
    actions: l.actions,
    delays: l.delays,
    models: [...decl.allows.models],
    workspace: [...decl.allows.workspace],
  };
}

// --- Canonical form and hash ----------------------------------------------------------------------

/** The canonical JSON of a value: object keys sorted, no whitespace. Undefined object values are
 * dropped, as `JSON.stringify` drops them. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): string => {
    if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Error(`${v} is not JSON`);
      return JSON.stringify(v);
    }
    if (typeof v !== "object") throw new Error(`a ${typeof v} is not JSON`);
    if (seen.has(v)) throw new Error("a cycle is not JSON");
    seen.add(v);
    const out = Array.isArray(v)
      ? `[${v.map((x) => (x === undefined ? "null" : walk(x))).join(",")}]`
      : `{${Object.keys(v)
          .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${walk((v as Record<string, unknown>)[k])}`)
          .join(",")}}`;
    seen.delete(v);
    return out;
  };
  return walk(value);
}

/**
 * A Chart's identity (ADR-0070, D-B): sha256 of the canonical JSON of its parsed data, 12 hex. So
 * key order, layout and comments in the text do not count.
 */
export function chartHash(chart: ParsedChart): string {
  return chartDigest(chart).slice(0, 12);
}

/** The full sha256 of a Chart's canonical JSON, 64 hex: a key no one can collide by search, as
 * the compile memo needs. {@link chartHash} is its first 12 hex, for display and the stamp. */
export function chartDigest(chart: ParsedChart): string {
  return createHash("sha256").update(canonicalJson(chart)).digest("hex");
}

/** The media type of a Chart's text, which the door schema states on each Chart field (`contentMediaType`). */
export const CHART_MEDIA_TYPE = "application/toml";

/** The hash of a Chart's text: {@link chartHash} of its parsed data. Throws {@link ChartRefusal}
 * when the text is not a TOML document of plain data, or is larger than the most that an Open body
 * may allow ({@link MAX_CHART_SIZE}): no text is parsed with no bound. */
export function chartTextHash(text: unknown): string {
  return chartHash(parseChart(text, MAX_CHART_SIZE, "the most that an Open body may allow is") as ParsedChart);
}

// --- The door -------------------------------------------------------------------------------------

/**
 * The most lines one refusal report holds, and the most characters of one line. The report goes to
 * the Caller, to a planner's context, to the store and to the log: with no bound, a Chart of 60 KB
 * whose faults each named every sibling state gave a report of 200 MB. A planner corrects a few
 * faults at a time, so it loses nothing that it can use.
 */
export const MAX_REPORT_LINES = 50;
export const MAX_REPORT_LINE = 1000;

/** A line cut at {@link MAX_REPORT_LINE} characters, by code points, so a cut never splits a pair. */
function reportLine(line: string): string {
  if (line.length <= MAX_REPORT_LINE) return line;
  const points = Array.from(line.slice(0, MAX_REPORT_LINE * 2));
  if (points.length <= MAX_REPORT_LINE) return line;
  return `${points.slice(0, MAX_REPORT_LINE).join("")} (the line is cut at ${MAX_REPORT_LINE} characters)`;
}

/** A report held to {@link MAX_REPORT_LINES} lines, each cut; a last line counts the lines left out. */
function boundedReport(report: readonly string[]): string[] {
  if (report.length <= MAX_REPORT_LINES) return report.map(reportLine);
  const shown = report.slice(0, MAX_REPORT_LINES - 1).map(reportLine);
  const more = report.length - shown.length;
  return [
    ...shown,
    `(chart): ${more} more lines are not shown; a report shows at most ${MAX_REPORT_LINES}: correct these faults, then send the Chart again`,
  ];
}

/** The door's refusal: one line per fault, each starting with the path in the Chart. The report is
 * bounded ({@link MAX_REPORT_LINES}, {@link MAX_REPORT_LINE}). */
export class ChartRefusal extends Error {
  readonly report: string[];
  constructor(report: readonly string[]) {
    const bounded = boundedReport(report);
    super(`Chart refused:\n${bounded.map((line) => `- ${line}`).join("\n")}`);
    this.name = "ChartRefusal";
    this.report = bounded;
  }
}

/** A Chart the door admitted: its text, its parsed data and hash, its minted events and Agents, its size. */
export type AdmittedChart = {
  /** The Chart's TOML text, as given: its layout and comments stay. */
  text: string;
  /** The text's parsed data, which the grammar and the door admitted. */
  chart: ParsedChart;
  hash: string;
  events: EventDef[];
  agents: Record<string, AgentDefinition>;
  /** The bytes of the text, in UTF-8. */
  size: number;
  /** The invoke ids of the Chart's Gates (ADR-0011), as `jr2Setup` names them: the names that the
   * `answer` scope can name them by (ADR-0078). */
  gates: string[];
};

/** What the door knows beyond the declaration and the lent set. */
export type AdmitOptions = {
  /**
   * The keys the Chart's `input` has: the body invoke's input minus its Chart fields (the
   * Chart wrapper's door schema minus its Chart fields, or the live input at start). Given, an
   * `input.<key>` reference is checked against it; absent, `input` references are not checked.
   */
  inputKeys?: readonly string[];
  /** The Repo Slots of the Workspace around the Open body, where the door can read them. Given and
   * not empty, a Turn's `cwd` and an Effect's `worktree` are required, a literal path's slot is
   * checked, and a literal `cwd` cannot be a slot's folder. Absent: the start of a Turn or an Effect
   * says the same of a missing `cwd`, of a Worktree path, and of a `cwd` that is a slot's folder. */
  repoSlots?: readonly string[];
};

const MAX_STATES = 200;
/** The longest delay a timer holds: Node clamps a longer `setTimeout` to 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;
const MAX_NESTING = 8;
/**
 * The most transitions (each arm of an `on`, `always`, `after`, `onDone` and `onError`), actions
 * (each of an `entry`, an `exit` and a transition's `actions`) and invokes one Chart may have. The
 * door's checks cost more than linear time in each (the party check pairs the invokes, the dataflow
 * check meets each write for each reference), so a Chart of a few KiB with thousands of them held
 * the event loop or the heap. Each bound is what {@link MAX_STATES} states with ten of each
 * would need, so no Chart that a planner writes for a task meets it.
 */
const MAX_TRANSITIONS = 2000;
const MAX_ACTIONS = 2000;
const MAX_INVOKES = 2000;

type Line = { rule: number; line: string };

/** The `{ states }` tree of an unknown value: its state count and its deepest nesting. */
function measure(text: unknown): { states: number; depth: number } {
  let states = 0;
  let depth = 0;
  const walk = (node: unknown, d: number): void => {
    const children = (node as { states?: unknown } | null)?.states;
    if (typeof children !== "object" || children === null || Array.isArray(children)) return;
    for (const child of Object.values(children)) {
      states++;
      depth = Math.max(depth, d + 1);
      if (d + 1 <= MAX_NESTING + 1) walk(child, d + 1);
    }
  };
  walk(text, 0);
  return { states, depth };
}

/** A zod issue tree as report lines. A union failure reports the arm the value came closest to. */
function issueLines(
  issues: readonly z.core.$ZodIssue[],
  base: PropertyKey[] = [],
): Array<{ path: PropertyKey[]; message: string; code: string }> {
  const out: Array<{ path: PropertyKey[]; message: string; code: string }> = [];
  for (const issue of issues) {
    const path = [...base, ...issue.path];
    if (issue.code === "invalid_union" && issue.errors.length) {
      const arms = issue.errors.map((arm) => issueLines(arm, path));
      const rootTypes = arms.every(
        (a) => a.length === 1 && a[0]!.code === "invalid_type" && a[0]!.path.length === path.length,
      );
      if (rootTypes) {
        const expected = [...new Set(issue.errors.map((arm) => String((arm[0] as { expected?: unknown }).expected)))];
        const found = /received (\w+)/.exec(arms[0]![0]!.message)?.[1];
        out.push({
          path,
          code: "invalid_type",
          message: `expected ${expected.join(" or ")}${found ? `, found ${found}` : ""}`,
        });
        continue;
      }
      const score = (arm: typeof out): number =>
        arm.reduce((s, l) => {
          if (l.path.length === path.length && l.code === "invalid_type") return s + 100;
          if (l.path.length === path.length + 1 && l.path[l.path.length - 1] === "type") return s + 50;
          return s + 1;
        }, 0);
      const best = arms.reduce((a, b) => (score(b) < score(a) ? b : a));
      out.push(...best);
      continue;
    }
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        out.push({ path: [...path, key], code: issue.code, message: NOT_IN_GRAMMAR });
      }
      continue;
    }
    if (issue.code === "invalid_key") {
      const inner = issue.issues.map((i) => i.message).join("; ");
      out.push({ path, code: issue.code, message: `the key is refused: ${inner}` });
      continue;
    }
    out.push({ path, code: issue.code, message: issue.message });
  }
  return out;
}

const pathText = (path: readonly PropertyKey[]): string => (path.length ? path.map(String).join(".") : "(chart)");

/** What an invoke's `src` names (rule 3). */
type InvokeKind = "agent" | "minted" | "effect" | "machine" | "gate" | "fail";

/** One state of the Chart, indexed for the checks. */
type Node = {
  key: string;
  /** The doc path: `states.review.states.wait`; the root's is "". */
  doc: string;
  state: ChartState;
  kind: NonNullable<ChartState["type"]>;
  parent?: Node;
  children: Map<string, Node>;
};

/** Where a reference may look for `event`. */
type EventScope =
  | { kind: "none"; why: string }
  | { kind: "event"; name: string }
  | { kind: "mechanism"; name: string }
  /** `src`: the invoke's own, and `runs` what it names, when the door knows it. */
  | { kind: "done"; src: string; runs: InvokeKind | "function" | undefined }
  | { kind: "error" }
  /** The event was refused: its `event` references are not checked again. */
  | { kind: "skip" };

/** One edge of a state: an arm of its `on`, `always`, `after`, or of an `onDone` or `onError` of its invokes. */
type Edge = {
  from: Node;
  /** The states it goes to; empty when it has no `target`. */
  targets: Node[];
  /** Is a target of it refused? */
  unresolved: boolean;
  reenter: boolean;
  /** The edge's path in the Chart. */
  doc: string;
};

/** A place in the search for an end ({@link Door.canEnd}), with the places that lead to it. */
type Spot = { before: Spot[] };

const at = (doc: string, rest: string): string => (doc ? `${doc}.${rest}` : rest);
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const listAt = <T>(v: T | T[] | undefined, path: string): Array<[T, string]> =>
  v === undefined ? [] : Array.isArray(v) ? v.map((x, i) => [x, `${path}.${i}`]) : [[v, path]];
/** Names for a report line, joined; past {@link MAX_REPORT_LINE} characters, the rest are counted. */
const names = (xs: readonly string[]): string => {
  if (!xs.length) return "none";
  let text = "";
  for (let i = 0; i < xs.length; i++) {
    const next = i === 0 ? xs[i]! : `${text}, ${xs[i]}`;
    if (next.length > MAX_REPORT_LINE) return `${text}, and ${xs.length - i} more`;
    text = next;
  }
  return text;
};

/** The longest part of a source line that a parse error's line shows. */
const SOURCE_LINE_MAX = 120;

/** A control character, or a line or paragraph separator: a space in the excerpt of a source line. */
const CONTROL = /[\x00-\x1f\x7f\u2028\u2029]/g;

/**
 * A parse error's one line: its line, its column, the parser's message and the source line. The
 * source line is found as `smol-toml` counts lines (a line ends at each `\n`); each control
 * character in it is a space, so the report stays one line, and it is cut by code points, so the
 * cut never splits a surrogate pair.
 */
function parseErrorLine(text: string, err: unknown): string {
  const e = err as { line?: unknown; column?: unknown; message?: unknown };
  const first = (String(e.message ?? err).split("\n")[0] ?? "").replace(/^Invalid TOML document: /, "");
  if (typeof e.line !== "number" || typeof e.column !== "number") return `(chart): the text is not TOML: ${first}`;
  const line = (text.split("\n")[e.line - 1] ?? "").replace(CONTROL, " ").trim();
  const source = Array.from(line).slice(0, SOURCE_LINE_MAX).join("");
  return `(chart): the text is not TOML, line ${e.line} column ${e.column}: ${first}${source ? `: ${source}` : ""}`;
}

/** The kind of a value that is not a string, as the first refusal line names it. */
function valueKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  const t = typeof value;
  return t === "object" ? "an object" : t === "undefined" ? "nothing" : `a ${t}`;
}

/**
 * The values TOML has and a Chart does not: a TOML date or time (`smol-toml` gives a `Date`), and
 * `inf` or `nan`. One walk with an explicit stack, so no text can overflow it; at most a few lines.
 */
function tomlValueFaults(value: unknown): string[] {
  const out: string[] = [];
  const stack: Array<{ v: unknown; path: PropertyKey[] }> = [{ v: value, path: [] }];
  while (stack.length && out.length < 8) {
    const { v, path } = stack.pop()!;
    if (v instanceof Date) {
      out.push(`${pathText(path)}: a TOML date is not a Chart value; write it as a string, in quotes`);
      continue;
    }
    if (typeof v === "number" && !Number.isFinite(v)) {
      const toml = Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf";
      out.push(`${pathText(path)}: ${toml} is not a Chart value; a Chart number is finite (not inf or nan)`);
      continue;
    }
    if (typeof v !== "object" || v === null || path.length >= MAX_JSON_DEPTH) continue;
    if (Array.isArray(v)) v.forEach((x, i) => stack.push({ v: x, path: [...path, i] }));
    else for (const [k, x] of Object.entries(v)) stack.push({ v: x, path: [...path, k] });
  }
  return out;
}

/** Plain data with the prototype of a plain object: `smol-toml` gives tables with none. The
 * nesting is bounded by {@link jsonFaults} first, so the recursion is too. */
function plainCopy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainCopy);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = plainCopy(v);
  return out;
}

/**
 * Read a Chart's text as data (ADR-0070), step 1 of the door: a string, at most `maxBytes` of
 * UTF-8 (checked before the parse), a TOML document, and only values that JSON has, nested at most
 * {@link MAX_JSON_DEPTH} deep with no key that reaches the prototype. An integer that a JavaScript
 * number cannot hold is a parse error of `smol-toml`. Throws {@link ChartRefusal}. TOML has no
 * `null`, so the data holds none.
 */
function parseChart(text: unknown, maxBytes: number, ceiling = "this Open body's ceiling is"): unknown {
  if (typeof text !== "string") {
    throw new ChartRefusal([`(chart): a Chart is a TOML document, given as a string; got ${valueKind(text)}`]);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new ChartRefusal([`(chart): the text is ${bytes} bytes; ${ceiling} ${maxBytes}`]);
  }
  let data: unknown;
  try {
    data = parseToml(text);
  } catch (err) {
    throw new ChartRefusal([parseErrorLine(text, err)]);
  }
  const values = tomlValueFaults(data);
  if (values.length) throw new ChartRefusal(values);
  const shape = jsonFaults(data);
  if (shape.length) throw new ChartRefusal(shape.map((f) => `${pathText(f.path)}: ${f.message}`));
  return plainCopy(data);
}

/**
 * Admit a Chart against an Open body's declaration and the lent set it has now (ADR-0070). `text`
 * is the Chart's TOML text; any other value is refused. Returns the admitted Chart, or throws
 * {@link ChartRefusal} with every fault, rule by rule.
 */
export function admitChart(
  text: unknown,
  decl: OpenBodyDeclaration,
  lent: LentParts,
  options: AdmitOptions = {},
): AdmittedChart {
  // 1. The text: a string, its size, the parse, its values; then the state count and nesting.
  const data = parseChart(text, decl.ceilings.size);
  const size = Buffer.byteLength(text as string, "utf8");
  const sized: string[] = [];
  const { states: stateCount, depth } = measure(data);
  if (stateCount > MAX_STATES) sized.push(`states: the Chart has ${stateCount} states; at most ${MAX_STATES}`);
  if (depth > MAX_NESTING) sized.push(`states: the Chart nests states ${depth} deep; at most ${MAX_NESTING}`);
  if (sized.length) throw new ChartRefusal(sized);

  // 2. Grammar. Under a body that allows no model, `agents` is one line of its own, and the grammar
  // does not read it: a planner removes the table, so a line about one of its entries misleads.
  const root = data as Record<string, unknown>;
  const mintless = decl.allows.models.length === 0 && Object.hasOwn(root, "agents");
  const agentsLine = mintless ? noModelAgentsLine(lentActorsOf(lendsOf(decl), lent)) : undefined;
  const { agents, ...rest } = root;
  const checked = mintless ? rest : data;
  let parsed: ReturnType<typeof BROAD_GRAMMAR.safeParse>;
  try {
    parsed = BROAD_GRAMMAR.safeParse(checked);
  } catch (err) {
    // The depth is bounded above, so the stack overflows only where zod spreads a list of issues
    // into one call: a list or a table with more wrong values than a call takes.
    if (!(err instanceof RangeError)) throw err;
    throw new ChartRefusal([...(agentsLine ? [agentsLine] : []), TOO_MANY_FAULTS]);
  }
  if (!parsed.success) {
    const lines = issueLines(parsed.error.issues).map((l) => `${pathText(l.path)}: ${l.message}`);
    throw new ChartRefusal(agentsLine ? [agentsLine, ...lines] : lines);
  }
  // The door reads the names of the Chart's `agents` (a `src` that names one is not a lent name's
  // fault), never their fields: it refuses the table with `agentsLine` alone.
  const table = typeof agents === "object" && agents !== null && !Array.isArray(agents);
  const chart = mintless ? ({ ...parsed.data, ...(table ? { agents } : {}) } as ParsedChart) : parsed.data;
  const counted = partsFaults(chart);
  if (counted.length) throw new ChartRefusal(agentsLine ? [agentsLine, ...counted] : counted);
  return new Door(chart, text as string, decl, lent, options, agentsLine).admit(size);
}

/** The lines of a Chart with more transitions, actions or invokes than one Chart may have. */
function partsFaults(chart: ParsedChart): string[] {
  let transitions = 0;
  let actions = 0;
  let invokes = 0;
  const arms = (ts: ChartTransitions | undefined): void => {
    for (const t of list(ts)) {
      transitions++;
      if (typeof t !== "string") actions += t.actions?.length ?? 0;
    }
  };
  const walk = (s: ChartState): void => {
    actions += (s.entry?.length ?? 0) + (s.exit?.length ?? 0);
    for (const inv of list(s.invoke)) {
      invokes++;
      arms(inv.onDone);
      arms(inv.onError);
    }
    for (const ts of Object.values(s.on ?? {})) arms(ts);
    arms(s.always);
    for (const ts of Object.values(s.after ?? {})) arms(ts);
    for (const child of Object.values(s.states ?? {})) walk(child);
  };
  for (const s of Object.values(chart.states)) walk(s);
  const out: string[] = [];
  const over = (n: number, max: number, what: string) => {
    if (n > max) out.push(`states: the Chart has ${n} ${what}; at most ${max}`);
  };
  over(transitions, MAX_TRANSITIONS, "transitions");
  over(actions, MAX_ACTIONS, "actions");
  over(invokes, MAX_INVOKES, "invokes");
  return out;
}

/** The line of a grammar that overflows the stack: a list or a table with too many wrong values. */
const TOO_MANY_FAULTS =
  "(chart): the text has more values that are not in the Chart grammar than one report can name; a list or a table holds too many";

/** The one line for `agents` under a body that allows no model: it names the Agents lent now. */
function noModelAgentsLine(lentNow: ReadonlyArray<{ name: string; kind: string }>): string {
  const agents = lentNow.filter((a) => a.kind === "Agent").map((a) => a.name);
  return `agents: this body allows no model, so a Chart under it mints no Agent; its Agents are the lent ones: ${names(agents)}`;
}

/** The lent actors by kind, as the lent set has them now: a declared name with no actor slot is not lent. */
function lentActorsOf(
  lends: ReturnType<typeof lendsOf>,
  lent: LentParts,
): Array<{ name: string; kind: "Agent" | "Effect" | "Machine" | "Gate slot" }> {
  const out: Array<{ name: string; kind: "Agent" | "Effect" | "Machine" | "Gate slot" }> = [];
  for (const name of lends.agents) if (name in lent.actors) out.push({ name, kind: "Agent" });
  for (const name of lends.effects) if (name in lent.actors) out.push({ name, kind: "Effect" });
  for (const name of lends.machines) if (name in lent.actors) out.push({ name, kind: "Machine" });
  for (const name of lends.gates) if (name in lent.actors) out.push({ name, kind: "Gate slot" });
  return out;
}

/** The outcomes of a Script and of a Query (ADR-0090), as a line of the door says them. */
const FUNCTION_OUTCOMES = "returned, threw, invalid, timeout or unknown";

/** What an Effect's input takes, for a line of the door. */
function shapeText(shape: InputShape): string {
  const joins = Object.entries(shape.joins ?? {}).map(([key, with_]) => `${key} may come with ${with_.join(", ")}`);
  const oneOf = shape.oneOf
    ? [`exactly one of ${shape.oneOf.join(", ")}${joins.length ? ` (${joins.join("; ")})` : ""}`]
    : [];
  const need = [...shape.required, ...oneOf].join(", ");
  const may = shape.optional.length ? `${need ? ", and " : ""}optionally ${shape.optional.join(", ")}` : "";
  return need || may ? `${need}${may}` : "nothing";
}

/** The checks from rule 3 on, over a Chart the grammar admitted. */
class Door {
  private readonly lines: Line[] = [];
  private readonly lends: ReturnType<typeof lendsOf>;
  private readonly root: Node;
  private readonly nodes: Node[] = [];
  /** The minted events' JSON Schemas, by name. */
  private readonly eventSchemas = new Map<string, Record<string, unknown>>();
  private readonly handled = new Set<string>();
  /** Every context path a generic `set`, `append` or `increment` writes, with the event its
   * transition handles. */
  private readonly written: Array<{
    path: Array<string | number>;
    kind: "set" | "append" | "increment";
    from?: ChartValue;
    scope: EventScope;
    /** The action's path in the Chart, for a line that names the write. */
    at: string;
  }> = [];
  /** {@link written} by the first segment of each path, made at the first dataflow question. */
  private writtenByFirst: Map<string, Door["written"]> | undefined;
  /** The answers of {@link contextSupplies}, by depth and path. */
  private readonly supplies = new Map<string, ContextSupply>();
  /** Every reference, checked once the walk has seen every write (rule 7). */
  private readonly refs: Array<{ ref: string; path: string; scope: EventScope; optionalOk: boolean }> = [];
  /** Every `always` edge, for the cycle check. */
  private readonly alwaysEdges: Array<{
    from: Node;
    targets: Node[];
    guarded: boolean;
    reenter: boolean;
    doc: string;
  }> = [];
  /** Every edge by the state it is on, for the check that the Chart can end. */
  private readonly edges = new Map<Node, Edge[]>();
  /** The Agent states that nothing ends, each with its own line: no second line says it again. */
  private readonly endlessTurns = new Set<Node>();
  /** What each invoke's `src` names, once rule 3 resolved it. */
  private readonly invokeKinds = new Map<ChartInvoke, NonNullable<ReturnType<Door["srcKind"]>>>();
  /** Every `jr2.sentBy` id, for the party check. */
  private readonly sentBys: Array<{ id: string; path: string }> = [];
  /** The Gates' invoke ids, which the party check finds. */
  private readonly gateIds = new Set<string>();

  private readonly chart: ParsedChart;
  private readonly text: string;
  private readonly decl: OpenBodyDeclaration;
  private readonly lent: LentParts;
  private readonly options: AdmitOptions;
  /** The line for `agents` under a body that allows no model, when the Chart has `agents`. */
  private readonly agentsLine: string | undefined;

  constructor(
    chart: ParsedChart,
    text: string,
    decl: OpenBodyDeclaration,
    lent: LentParts,
    options: AdmitOptions,
    agentsLine?: string,
  ) {
    this.chart = chart;
    this.agentsLine = agentsLine;
    this.text = text;
    this.decl = decl;
    this.lent = lent;
    this.options = options;
    this.lends = lendsOf(decl);
    this.root = this.index("(root)", "", { initial: chart.initial, states: chart.states }, undefined, "compound");
    for (const [name, ev] of Object.entries(chart.events ?? {})) this.eventSchemas.set(name, ev.input);
  }

  private fail(rule: number, line: string): void {
    // Cut here too, so the lines that the report leaves out hold no more than it would.
    this.lines.push({ rule, line: reportLine(line) });
  }

  private index(key: string, doc: string, state: ChartState, parent: Node | undefined, kind?: Node["kind"]): Node {
    const node: Node = {
      key,
      doc,
      state,
      kind: kind ?? state.type ?? (state.states && Object.keys(state.states).length ? "compound" : "atomic"),
      parent,
      children: new Map(),
    };
    if (parent) this.nodes.push(node);
    for (const [k, child] of Object.entries(state.states ?? {})) {
      node.children.set(k, this.index(k, at(doc, `states.${k}`), child, node));
    }
    return node;
  }

  admit(size: number): AdmittedChart {
    this.checkEvents();
    this.checkAgents();
    if (!this.root.children.has(this.chart.initial)) {
      this.fail(
        6,
        `initial: "${this.chart.initial}" is not a state here; states: ${names([...this.root.children.keys()])}`,
      );
    }
    for (const node of this.nodes) this.checkState(node);
    this.checkUnhandled();
    this.checkAlwaysCycles();
    this.checkParties();
    this.checkEnds();
    this.checkOutput(this.chart.output, "output", {
      kind: "none",
      why: "the Chart's output is resolved when it is done",
    });
    this.checkAllRefs();

    if (this.lines.length) {
      const sorted = this.lines.map((l, i) => ({ ...l, i })).sort((a, b) => a.rule - b.rule || a.i - b.i);
      throw new ChartRefusal(sorted.map((l) => l.line));
    }
    const events = Object.entries(this.chart.events ?? {}).map(([name, ev]) => this.eventDef(name, ev)!);
    const agents: Record<string, AgentDefinition> = {};
    for (const [slot, a] of Object.entries(this.chart.agents ?? {})) agents[slot] = { ...a };
    const admitted: AdmittedChart = {
      text: this.text,
      chart: this.chart,
      hash: chartHash(this.chart),
      events,
      agents,
      size,
      gates: [...this.gateIds],
    };
    this.trialCompile(admitted);
    return admitted;
  }

  /**
   * The last check: compile the Chart as the Open body will, so `jr2Setup`'s own refusals (ADR-0011,
   * ADR-0015, ADR-0067) and its load warnings are lines of this report, at every door (a PUT, a
   * Chart file, a one-shot start) and not first at the body's start. For a Chart a warning is a
   * refusal: no author reads a planner's Chart at load, so a warning nobody reads is a silent fault.
   */
  private trialCompile(admitted: AdmittedChart): void {
    let lines: string[];
    try {
      const machine = compileChart(admitted, this.lent, this.decl);
      lines = loadWarningsOf(machine);
    } catch (err) {
      if (err instanceof ChartRefusal) throw err;
      lines = [err instanceof Error ? err.message : String(err)];
    }
    if (lines.length) throw new ChartRefusal(lines.map((l) => `(chart): ${l.replace(/^machine "[^"]*": /, "")}`));
  }

  // --- rule 3: names --------------------------------------------------------------------------------

  /** The lent actors by kind, as the lent set has them now. */
  private lentActors(): Array<{ name: string; kind: "Agent" | "Effect" | "Machine" | "Gate slot" }> {
    return lentActorsOf(this.lends, this.lent);
  }

  private lentText(): string {
    const actors = this.lentActors().map((a) => `${a.name} (${a.kind})`);
    const minted = Object.keys(this.chart.agents ?? {});
    const kit = [...(this.lends.gate ? ["gate"] : []), ...(this.lends.fail ? ["fail"] : [])];
    return `lent: ${names(actors)}; kit: ${kit.length ? kit.join(", ") : "none"}; minted: ${names(minted)}`;
  }

  /** What an invoke's `src` names, or undefined after a refusal line. */
  private srcKind(src: string, path: string): InvokeKind | undefined {
    const lentNow = (name: string) => name in this.lent.actors;
    const declared = [...this.lends.agents, ...this.lends.effects, ...this.lends.machines, ...this.lends.gates];
    if (declared.includes(src) && !lentNow(src)) {
      this.fail(
        3,
        `${path}: "${src}" is lent by the Open body, but the Chart wrapper has no actor slot "${src}" now; ${this.lentText()}`,
      );
      return undefined;
    }
    if (this.lends.agents.includes(src)) return "agent";
    if (this.lends.effects.includes(src)) return "effect";
    if (this.lends.machines.includes(src)) return "machine";
    if (this.lends.gates.includes(src)) {
      // A lent Gate slot (ADR-0011, ADR-0070): its handlers and its look give its `delivers`, which
      // the Chart's Machine must take. One that is not in the Chart's Vocabulary could never arrive.
      const slot = this.lent.actors[src];
      const outside = isGateSlot(slot)
        ? slot.gateSlot.delivers.map((d) => d.name).filter((name) => !this.eventSchemas.has(name))
        : [];
      if (outside.length) {
        this.fail(
          3,
          `${path}: the Gate slot "${src}" delivers ${outside.map((n) => `"${n}"`).join(", ")}, which ${outside.length > 1 ? "are" : "is"} not in the Chart's \`events\` (events: ${names([...this.eventSchemas.keys()])}); declare ${outside.length > 1 ? "them" : "it"} in \`events\` and handle ${outside.length > 1 ? "them" : "it"} on this state`,
        );
        return undefined;
      }
      return "gate";
    }
    if (src === "gate") {
      if (this.lends.gate) return "gate";
      this.fail(
        3,
        `${path}: "gate" is the kit's Gate, which waits for an outside answer (a human, a webhook), and this Open body does not lend it (\`lends.gate: true\` would); ${this.lentText()}`,
      );
      return undefined;
    }
    if (src === "fail") {
      if (this.lends.fail) return "fail";
      this.fail(
        3,
        `${path}: "fail" is the kit's Part that ends the run as a Failure, and this Open body does not lend it (\`lends.fail: true\` would); ${this.lentText()}`,
      );
      return undefined;
    }
    if (Object.hasOwn(this.chart.agents ?? {}, src)) return "minted";
    this.fail(3, `${path}: "${src}" is not a lent actor or an Agent of this Chart; ${this.lentText()}`);
    return undefined;
  }

  private checkGuard(guard: ChartGuard, path: string, scope: EventScope): void {
    if (typeof guard === "string") return this.checkGuardName(guard, path, scope);
    if ("not" in guard) return this.checkGuard(guard.not, `${path}.not`, scope);
    if ("and" in guard) return guard.and.forEach((g, i) => this.checkGuard(g, `${path}.and.${i}`, scope));
    if ("or" in guard) return guard.or.forEach((g, i) => this.checkGuard(g, `${path}.or.${i}`, scope));
    if (guard.type === SENT_BY) {
      this.sentBys.push({ id: (guard.params as { id: string }).id, path: `${path}.params.id` });
      return;
    }
    this.checkGuardName(guard.type, `${path}.type`, scope);
    if (isKitGuard(guard.type)) {
      if (guard.params !== undefined) this.fail(3, `${path}.params: "${guard.type}" takes no params`);
      return;
    }
    if (guard.params !== undefined) this.checkRefs(guard.params, `${path}.params`, scope);
  }

  /** Is this lent Effect a Script or a Query? */
  private isFunction(src: string): boolean {
    return functionOf(this.lent.actors[src]) !== undefined;
  }

  /** A test of an outcome that the invoke cannot have would never be true, and the Chart would take
   * another edge each time. */
  private checkOutcomeGuard(name: string, path: string, scope: EventScope): void {
    // The invoke has its own line.
    if (scope.kind === "done" && scope.runs === undefined) return;
    const onFunction = scope.kind === "done" && scope.runs === "function";
    if (name === READY_GUARD && onFunction) {
      this.fail(
        3,
        `${path}: "${READY_GUARD}" is for a cut, and "${scope.src}" is never \`ready\`: its outcome is ${FUNCTION_OUTCOMES}; write "${RETURNED_GUARD}" for \`returned\``,
      );
    }
    if (name === RETURNED_GUARD && !onFunction) {
      const functions = this.lends.effects.filter((n) => this.isFunction(n));
      this.fail(
        3,
        `${path}: "${RETURNED_GUARD}" is only for the \`onDone\` of a lent Script or a lent Query, and it is never true here; lent Scripts and Queries: ${names(functions)}`,
      );
    }
  }

  private checkGuardName(name: string, path: string, scope: EventScope): void {
    if (isKitGuard(name)) return this.checkOutcomeGuard(name, path, scope);
    const lent = this.lends.guards.filter((g) => g in this.lent.guards);
    if (this.lends.guards.includes(name) && !(name in this.lent.guards)) {
      this.fail(
        3,
        `${path}: guard "${name}" is lent by the Open body, but the Chart wrapper has no guard "${name}" now; lent guards: ${names(lent)}`,
      );
    } else if (!this.lends.guards.includes(name)) {
      this.fail(
        3,
        `${path}: "${name}" is not a lent guard; lent guards: ${names(lent)} (and ${SENT_BY} with params { id }, ${FAILURE_GUARD}, ${READY_GUARD} and ${RETURNED_GUARD})`,
      );
    }
  }

  private checkAction(action: ChartAction, path: string, scope: EventScope): void {
    const t = action.type;
    if ((GENERIC_ACTIONS as readonly string[]).includes(t)) {
      const write = action as { path: string; from?: ChartValue };
      if (t === "set" || t === "append") this.checkRefs(write.from, `${path}.from`, scope, true);
      if (t === "set" || t === "append" || t === "increment") {
        this.written.push({
          path: pathSegments(write.path),
          kind: t,
          ...(write.from === undefined ? {} : { from: write.from }),
          scope,
          at: path,
        });
      }
      return;
    }
    const lent = this.lends.actions.filter((a) => a in this.lent.actions);
    if (this.lends.actions.includes(t) && !(t in this.lent.actions)) {
      this.fail(
        3,
        `${path}.type: action "${t}" is lent by the Open body, but the Chart wrapper has no action "${t}" now; lent actions: ${names(lent)}`,
      );
    } else if (!this.lends.actions.includes(t)) {
      this.fail(
        3,
        `${path}.type: "${t}" is not a generic or a lent action; generic: ${GENERIC_ACTIONS.join(", ")}; lent: ${names(lent)}`,
      );
    }
    const params = (action as { params?: unknown }).params;
    if (params !== undefined) this.checkRefs(params, `${path}.params`, scope);
  }

  private checkDelay(key: string, path: string): void {
    if (/^(0|[1-9][0-9]*)$/.test(key)) {
      // A timer above the clamp fires at once (Node's setTimeout, which xstate's clock uses), the
      // same silent fault as an unknown delay; one above the wall clock can never fire.
      const ms = Number(key);
      const wall = durationMs(this.decl.ceilings.wallClock);
      if (ms > MAX_TIMER_MS) {
        this.fail(3, `${path}: ${key} ms is more than a timer holds (${MAX_TIMER_MS} ms, about 24.8 days)`);
      } else if (wall !== undefined && ms > wall) {
        this.fail(
          3,
          `${path}: ${key} ms is more than this Open body's wallClock ceiling (${this.decl.ceilings.wallClock}), so it never fires`,
        );
      }
      return;
    }
    const lent = this.lends.delays.filter((d) => d in this.lent.delays);
    if (this.lends.delays.includes(key) && !(key in this.lent.delays)) {
      this.fail(
        3,
        `${path}: delay "${key}" is lent by the Open body, but the Chart wrapper has no delay "${key}" now; lent delays: ${names(lent)}`,
      );
    } else if (!this.lends.delays.includes(key)) {
      this.fail(3, `${path}: "${key}" is not a lent delay or an integer of ms; lent delays: ${names(lent)}`);
    }
  }

  /** An `on` key: a Chart event, a mechanism event, or a refusal. */
  private onScope(name: string, path: string): EventScope | undefined {
    if (name === "*") {
      this.fail(3, `${path}: "*" is refused; handle each event by name`);
      return undefined;
    }
    if (name.startsWith("xstate.done.actor.") || name.startsWith("xstate.error.actor.")) {
      this.fail(3, `${path}: "${name}" is refused; write the invoke's \`onDone\` or \`onError\``);
      return undefined;
    }
    if (Object.hasOwn(MECHANISM_EVENTS, name)) return { kind: "mechanism", name };
    if (name.includes(".")) {
      this.fail(
        3,
        `${path}: "${name}" is not an event a Chart may handle (a dotted name is the kit's); mechanism events: ${Object.keys(MECHANISM_EVENTS).join(", ")}; a pick is a Chart event: declare it in \`events\` under a name with no dot, and handle it here in \`on\``,
      );
      return undefined;
    }
    this.handled.add(name);
    if (!this.eventSchemas.has(name)) {
      this.fail(
        4,
        `${path}: event "${name}" is not declared in the Chart's \`events\`; declared: ${names([...this.eventSchemas.keys()])}; a state handles only the events the Chart declares: add \`events.${name}\` with its \`input\` schema (type object), and an Agent in this state gets it as a pick`,
      );
      return undefined;
    }
    return { kind: "event", name };
  }

  // --- rule 4: events -------------------------------------------------------------------------------

  private readonly defs = new Map<string, EventDef | undefined>();

  private eventDef(name: string, ev: ChartEvent): EventDef | undefined {
    if (this.defs.has(name)) return this.defs.get(name);
    let def: EventDef | undefined;
    const path = `events.${name}.input`;
    const faults = payloadSchemaFaults(ev.input);
    if (faults.length) {
      for (const f of faults) this.fail(4, `${pathText([path, ...f.path])}: ${f.message}`);
      this.defs.set(name, undefined);
      return undefined;
    }
    try {
      const input = z.fromJSONSchema(ev.input as never);
      if (!(input instanceof z.ZodObject)) {
        this.fail(4, `${path}: the payload schema must read as an object schema`);
      } else {
        def = defineEvent({
          name,
          input,
          ...(ev.description === undefined ? {} : { description: ev.description }),
          ...(ev.audience === undefined ? {} : { audience: ev.audience }),
        });
      }
    } catch (err) {
      const message = (err as Error).message.replace(/^defineEvent: /, "");
      this.fail(4, `${path}: ${message}`);
    }
    this.defs.set(name, def);
    return def;
  }

  private checkEvents(): void {
    for (const [name, ev] of Object.entries(this.chart.events ?? {})) this.eventDef(name, ev);
  }

  private checkUnhandled(): void {
    for (const name of this.eventSchemas.keys()) {
      if (!this.handled.has(name)) {
        this.fail(
          4,
          `events.${name}: no state handles "${name}"; a pick no state takes is on no Menu and no Gate; handle it in the \`on\` of the state whose Agent should pick it`,
        );
      }
    }
  }

  // --- rule 5: minted Agents ------------------------------------------------------------------------

  private checkAgents(): void {
    // A body that allows no model: a Chart under it mints no Agent, so `agents` is one line, which
    // names the Agents the Chart can run (ADR-0070).
    if (this.agentsLine !== undefined) {
      this.fail(5, this.agentsLine);
      return;
    }
    const lentNames = new Set([
      ...this.lends.agents,
      ...this.lends.effects,
      ...this.lends.machines,
      ...this.lends.gates,
      "gate",
      "fail",
    ]);
    for (const [slot, a] of Object.entries(this.chart.agents ?? {})) {
      const path = `agents.${slot}`;
      if (lentNames.has(slot)) {
        this.fail(
          5,
          `${path}: "${slot}" is a lent name; a minted Agent takes a slot key of its own; a lent Agent needs no entry in \`agents\`: invoke it as \`src: "${slot}"\` with a \`prompt\``,
        );
      }
      if (!this.decl.allows.models.includes(a.model)) {
        this.fail(
          5,
          `${path}.model: "${a.model}" is not a model this Open body allows; allowed: ${names(this.decl.allows.models)}`,
        );
      }
      const workspace = a.workspace ?? "write";
      if (!this.decl.allows.workspace.includes(workspace)) {
        this.fail(
          5,
          `${path}.workspace: "${workspace}"${a.workspace ? "" : " (the default)"} is not a Workspace access this Open body allows; allowed: ${names(this.decl.allows.workspace)}`,
        );
      }
    }
  }

  // --- rule 6: structure ----------------------------------------------------------------------------

  private checkStructure(node: Node): void {
    const s = node.state;
    const path = node.doc;
    const kids = [...node.children.keys()];
    if (node.kind === "compound") {
      if (!kids.length) this.fail(6, `${path}: a compound state has child \`states\``);
      else if (s.initial === undefined)
        this.fail(6, `${path}.initial: a compound state names its initial child; states: ${names(kids)}`);
      else if (!node.children.has(s.initial))
        this.fail(6, `${path}.initial: "${s.initial}" is not a child; states: ${names(kids)}`);
    } else if (s.initial !== undefined) {
      this.fail(6, `${path}.initial: a ${node.kind} state has no \`initial\``);
    }
    if ((node.kind === "atomic" || node.kind === "final" || node.kind === "history") && kids.length) {
      this.fail(6, `${path}.states: a ${node.kind} state has no child states`);
    }
    // The grammar passes a state `output` on (a measured lure), so that this line comes in one
    // report with every other fault: a Chart has no state `onDone` to read a state's output.
    if (Object.hasOwn(s, "output")) {
      this.fail(
        6,
        `${path}.output: a state has no \`output\`; write the Chart's \`output\` at its root, beside \`states\`: it is resolved from \`context\` when the Chart reaches a final state`,
      );
    }
    if (node.kind === "final") {
      for (const key of ["on", "invoke", "always", "after"] as const) {
        if (s[key] !== undefined) this.fail(6, `${path}.${key}: a final state has no \`${key}\``);
      }
    }
    if (s.history !== undefined && node.kind !== "history")
      this.fail(6, `${path}.history: only a history state has \`history\``);
  }

  /** Resolve a target as xstate does: `#<id>.a.b` from the root, `.child` below the source, else a sibling path. */
  private resolveTarget(target: string, source: Node, path: string): Node | undefined {
    const walk = (from: Node, keys: string[]): Node | undefined => {
      let n: Node | undefined = from;
      for (const k of keys) {
        n = n.children.get(k);
        if (!n) return undefined;
      }
      return n;
    };
    let found: Node | undefined;
    if (target.startsWith("#")) {
      const [id, ...keys] = target.slice(1).split(".");
      if (this.chart.id === undefined) {
        this.fail(
          6,
          `${path}: "${target}" is a \`#\` target, which needs the Chart's \`id\`; write a sibling or ".child" target, or give the Chart an \`id\``,
        );
        return undefined;
      }
      if (id !== this.chart.id) {
        this.fail(6, `${path}: "${target}" names "#${id}"; this Chart's id is "${this.chart.id}"`);
        return undefined;
      }
      found = walk(this.root, keys);
    } else if (target.startsWith(".")) {
      found = walk(source, target.slice(1).split("."));
    } else {
      found = walk(source.parent ?? this.root, target.split("."));
    }
    if (!found) {
      const siblings = [...(source.parent ?? this.root).children.keys()];
      this.fail(6, `${path}: target "${target}" resolves to no state; siblings: ${names(siblings)}`);
    }
    return found;
  }

  /** Every state below `node`. */
  private descendants(node: Node): Node[] {
    const out: Node[] = [];
    const walk = (n: Node): void => {
      for (const c of n.children.values()) {
        out.push(c);
        walk(c);
      }
    };
    walk(node);
    return out;
  }

  /** The states a state's entry enters below it: its initial child, or every region of a parallel. */
  private enterDown(n: Node, into: Set<Node>): void {
    into.add(n);
    if (n.kind === "parallel") for (const c of n.children.values()) this.enterDown(c, into);
    else if (n.kind === "compound" && n.state.initial !== undefined) {
      const c = n.children.get(n.state.initial);
      if (c) this.enterDown(c, into);
    }
  }

  /** The transition domain, as xstate takes it: the source for a target below it (no `reenter`),
   * else the nearest proper ancestor of the source that holds every target. */
  private domainOf(e: { from: Node; targets: Node[]; reenter: boolean }): Node {
    if (!e.targets.length) return e.from;
    if (!e.reenter && e.targets.every((t) => t !== e.from && isAncestorOrSelf(e.from, t))) return e.from;
    for (let a = e.from.parent; a; a = a.parent) if (e.targets.every((t) => isAncestorOrSelf(a, t))) return a;
    return this.root;
  }

  /**
   * The states an `always` edge enters, or keeps active as the source's ancestors: each target with
   * its ancestors and its initial descendants, the other regions of a parallel state on the way in,
   * and, for a history target, every state below its parent (what it may restore). A targetless
   * edge keeps its source.
   */
  private enteredBy(e: { from: Node; targets: Node[]; reenter: boolean }): Set<Node> {
    const out = new Set<Node>();
    if (!e.targets.length) {
      for (let n: Node | undefined = e.from; n; n = n.parent) out.add(n);
      return out;
    }
    const domain = this.domainOf(e);
    for (const t of e.targets) {
      for (let n: Node | undefined = t; n; n = n.parent) {
        out.add(n);
        // A parallel state on the way in, the domain included, enters its other regions too.
        if (n.kind === "parallel" && isAncestorOrSelf(domain, n)) {
          for (const c of n.children.values()) if (!isAncestorOrSelf(c, t)) this.enterDown(c, out);
        }
      }
      if (t.kind === "history") {
        const parent = t.parent ?? this.root;
        for (const d of this.descendants(parent)) out.add(d);
      } else this.enterDown(t, out);
    }
    return out;
  }

  /** The states an `always` edge may leave active outside its domain: every state in the other
   * regions of a parallel state above the domain (any of them may be active). */
  private keptBy(e: { from: Node; targets: Node[]; reenter: boolean }): Set<Node> {
    const out = new Set<Node>();
    const domain = this.domainOf(e);
    for (let a: Node = domain; a.parent; a = a.parent) {
      const p: Node = a.parent;
      if (p.kind !== "parallel") continue;
      for (const c of p.children.values() as Iterable<Node>) {
        if (c === a) continue;
        out.add(c);
        for (const d of this.descendants(c)) out.add(d);
      }
    }
    return out;
  }

  /**
   * No `always` cycle with an unguarded edge: such a cycle never ends, and exhausts the heap. An
   * edge can follow another when its source is entered by it, or stays active beside it in another
   * region of a parallel state. An edge whose source no `always` edge enters fires at most once, so
   * it is in no cycle (the fixed point below drops it): a region's one-time step beside another
   * region's loop is no cycle.
   */
  private checkAlwaysCycles(): void {
    // The search is over states, not over edges: the edges of one source with the same targets
    // enter the same states, so they are one step. A Chart of 40 KB with ten thousand copies of
    // one edge made the edge-by-edge search quadratic in memory and ended the process.
    type Step = { from: Node; entered: Set<Node>; kept: Set<Node>; unguarded?: string };
    const steps = new Map<string, Step>();
    for (const e of this.alwaysEdges) {
      const key = `${e.from.doc}|${e.reenter}|${e.targets.map((t) => t.doc).join("|")}`;
      let step = steps.get(key);
      if (!step) {
        step = { from: e.from, entered: this.enteredBy(e), kept: this.keptBy(e) };
        steps.set(key, step);
      }
      if (!e.guarded) step.unguarded ??= e.doc;
    }
    const all = [...steps.values()];
    // A source that no live step enters fires at most once: drop it, until none drops.
    const enteredFrom = new Map<Node, Set<Node>>();
    for (const st of all) {
      for (const n of st.entered) {
        if (!enteredFrom.has(n)) enteredFrom.set(n, new Set());
        enteredFrom.get(n)!.add(st.from);
      }
    }
    const live = new Set(all.map((st) => st.from));
    for (let changed = true; changed; ) {
      changed = false;
      for (const n of [...live]) {
        if (![...(enteredFrom.get(n) ?? [])].some((m) => live.has(m))) {
          live.delete(n);
          changed = true;
        }
      }
    }
    // The live sources that each step can be followed by, and the same for each source.
    const nextOf = (st: Step): Set<Node> => new Set([...live].filter((n) => st.entered.has(n) || st.kept.has(n)));
    const stepNext = new Map(all.map((st) => [st, nextOf(st)] as const));
    const after = new Map<Node, Set<Node>>();
    const stepsFrom = new Map<Node, Step[]>();
    for (const st of all) {
      if (!live.has(st.from)) continue;
      if (!after.has(st.from)) after.set(st.from, new Set());
      for (const n of stepNext.get(st)!) after.get(st.from)!.add(n);
      if (st.unguarded !== undefined) stepsFrom.set(st.from, [...(stepsFrom.get(st.from) ?? []), st]);
    }
    const reported = new Set<Step>();
    for (const st of all) {
      if (st.unguarded === undefined || reported.has(st) || !live.has(st.from)) continue;
      // The shortest way from this step back to its source, one parent link for each state.
      const home = st.from;
      const parent = new Map<Node, Node | undefined>();
      const queue: Node[] = [];
      for (const n of stepNext.get(st)!) {
        if (!parent.has(n)) {
          parent.set(n, undefined);
          queue.push(n);
        }
      }
      let last: Node | undefined;
      for (let qi = 0; qi < queue.length && last === undefined; qi++) {
        const cur = queue[qi]!;
        if (cur === home) {
          last = cur;
          break;
        }
        for (const n of after.get(cur) ?? []) {
          if (parent.has(n)) continue;
          parent.set(n, cur);
          queue.push(n);
        }
      }
      if (last === undefined) continue;
      // The cycle's states: the source, then each state after it, back to the source.
      const way: Node[] = [];
      for (let n: Node | undefined = parent.get(home); n !== undefined; n = parent.get(n)) way.unshift(n);
      const cycle = [home, ...way];
      // Each unguarded step from a state of the cycle to the next one is in this line.
      cycle.forEach((n, i) => {
        const to = cycle[(i + 1) % cycle.length]!;
        for (const other of stepsFrom.get(n) ?? []) if (stepNext.get(other)!.has(to)) reported.add(other);
      });
      reported.add(st);
      const states = cycle.map((n) => n.doc.replace(/^states\./, "").replace(/\.states\./g, "."));
      this.fail(
        6,
        `${st.unguarded}: an \`always\` cycle (${[...states, states[0]].join(" -> ")}) has an unguarded edge; it would never end: guard every edge of it`,
      );
    }
  }

  /**
   * The Chart must be able to end, from its initial state and from each state that it can get to: a
   * Chart that cannot holds its run to the wall clock. The check reads the edges as a graph and no
   * guard. An END is a final state directly under the root, as xstate ends a Machine (a final state
   * inside another state ends nothing: a Chart has no state `onDone`), or a state that runs the
   * kit's `fail`. Where the door cannot tell, and where another line already says what is wrong (a
   * refused target, a refused `initial`, an Agent's Turn that nothing ends), it says that the Chart
   * can end. So it refuses no Chart for a second reason that the first correction takes away.
   *
   * What a history state enters depends on where the run was before. So a line is only for a state
   * that the Chart gets to with no help of a history state, and the search for an end counts each
   * state that one could restore. The check can thus miss a dead end, below a parallel state too, and
   * it refuses no Chart that can end from each state that it gets to.
   *
   * Each walk visits a state, and each edge, a fixed number of times.
   */
  private checkEnds(): void {
    if (!this.root.children.has(this.chart.initial)) return;
    const { active } = this.reached(true);
    const { entered } = this.reached(false);
    const canEnd = this.canEnd(active);
    const dead = new Set<Node>();
    for (const n of entered) {
      if (n.kind === "compound" || n.kind === "history" || canEnd(n)) continue;
      // The regions of a parallel state end or go on together: one line, at the outermost one.
      let stuck = n;
      for (let a = n.parent; a; a = a.parent) if (a.kind === "parallel") stuck = a;
      dead.add(stuck);
    }
    if (dead.size === 0) return;
    const ends = [...this.root.children.values()].filter((n) => n.kind === "final").map((n) => n.key);
    const none = !ends.length && !canEnd(this.root);
    if (none) {
      this.fail(
        6,
        'states: the Chart has no final state directly under `states`, so it can never end; write one as `[states.<final>]` with `type = "final"`, and give an edge `target = "<final>"`',
      );
    }
    // A Chart with no final state that can end has a state that runs `fail`.
    const end = ends.length ? ` (${names(ends)})` : none ? "" : " (write one as `[states.<final>]`: there is none)";
    // In the order of the Chart, not in the order of the walk. The states that no edge leaves are
    // first: each other dead end leads to one of them, or to a cycle.
    const inOrder = this.nodes.filter((n) => dead.has(n)).map((n) => ({ n, away: this.leadsTo(n, active) }));
    for (const { n, away } of inOrder) if (!away.length) this.noWayOn(n, end);
    // The line of a Chart with no final state says all that there is to say of the others.
    if (none) return;
    for (const { n, away } of inOrder) {
      if (!away.length) continue;
      const to = away.map((t) => t.doc.replace(/^states\./, "").replace(/\.states\./g, "."));
      this.fail(
        6,
        `${n.doc}: the Chart can never end from this state: its edges lead only to ${names(to)}, and no way from there gets to a final state; write an edge with the \`target\` of a final state${end}, or of a state that leads to one`,
      );
    }
  }

  /** The other states that the edges of a state, and of each state above it, go to; for a parallel
   * state, the states outside it that the edges of its regions go to as well. */
  private leadsTo(n: Node, active: ReadonlySet<Node>): Node[] {
    const onIt: Edge[] = [];
    for (let a: Node | undefined = n; a; a = a.parent) onIt.push(...(this.edges.get(a) ?? []));
    if (n.kind === "parallel") {
      for (const d of this.descendants(n)) if (active.has(d)) onIt.push(...(this.edges.get(d) ?? []));
    }
    const away = new Set<Node>();
    for (const e of onIt) {
      for (const t of e.targets) if (t !== n && !(n.kind === "parallel" && isAncestorOrSelf(n, t))) away.add(t);
    }
    return [...away];
  }

  /** The line of a state that no edge leaves. `end`: the names of the final states. */
  private noWayOn(n: Node, end: string): void {
    const lead = `and lead the Chart to a final state${end}`;
    if (n.kind === "parallel") {
      this.fail(
        6,
        `${n.doc}: no edge leaves this parallel state, so the Chart stays here and never ends: a parallel state does not end when its regions end; write an edge, on it or on a state in it, with a \`target\` outside it, ${lead}`,
      );
      return;
    }
    if (n.kind === "final") {
      this.fail(
        6,
        `${n.doc}: this final state is inside another state, so it does not end the Chart, and no edge leaves it: the Chart stays here; only a final state directly under the root \`states\` ends the Chart; write an edge on ${n.parent!.doc} with a \`target\` outside ${n.parent!.doc}, or give that \`target\` to each edge that goes to this final state, ${lead}`,
      );
      return;
    }
    const own = this.edges.get(n) ?? [];
    const short = (e: Edge): string => e.doc.slice(n.doc.length + 1);
    const some = (es: Edge[]): string =>
      names(es.slice(0, 4).map(short)) + (es.length > 4 ? `, and ${es.length - 4} more` : "");
    const bare = own.filter((e) => !e.targets.length);
    const back = own.filter((e) => e.targets.length);
    const why = [
      ...(bare.length
        ? [`${some(bare)} ${bare.length > 1 ? "have" : "has"} no \`target\`, and an edge goes on only with one`]
        : []),
      ...(back.length ? [`${some(back)} ${back.length > 1 ? "go" : "goes"} back to this state`] : []),
    ];
    const write = own.length
      ? 'write `target = "<state>"` in an edge of this state'
      : 'give this state an edge with `target = "<state>"`';
    this.fail(
      6,
      `${n.doc}: no edge leaves this state, so the Chart stays here and never ends${why.length ? ` (${why.join("; ")})` : ""}; ${write}, with the name of the next state, ${lead}`,
    );
  }

  /**
   * The states that the Chart can get to from its initial state. `entered`: a state that an edge, an
   * `initial` or a region of a parallel state enters. `active`: each of them, and each state above
   * one, whose edges the Chart can take there. `history`: what an edge to a history state can enter
   * is there too: the `initial` of its parent, and each state that it can restore. Without it, such
   * an edge enters nothing, so the Chart can get to each state of the answer for certain, as far as
   * its guards permit.
   */
  private reached(history: boolean): { entered: Set<Node>; active: Set<Node> } {
    const entered = new Set<Node>();
    const active = new Set<Node>();
    const queue: Node[] = [];
    // The parents of the shallow history states that an edge goes to. Such a state restores a child
    // that was active, and that child goes to its own `initial`.
    const restored = new Set<Node>();
    const activate = (n: Node): void => {
      if (active.has(n)) return;
      active.add(n);
      queue.push(n);
      if (n.parent && restored.has(n.parent)) enter(n);
    };
    const enter = (n: Node): void => {
      if (entered.has(n)) return;
      entered.add(n);
      activate(n);
      if (n.kind === "parallel") for (const c of n.children.values()) enter(c);
      else if (n.kind === "compound") {
        const c = n.children.get(n.state.initial ?? "");
        if (c) enter(c);
      } else if (n.kind === "history" && n.parent) {
        enter(n.parent);
        if (n.state.history === "deep" || restored.has(n.parent)) return;
        restored.add(n.parent);
        for (const c of n.parent.children.values()) if (active.has(c)) enter(c);
      }
    };
    activate(this.root);
    enter(this.root.children.get(this.chart.initial)!);
    for (let i = 0; i < queue.length; i++) {
      for (const e of this.edges.get(queue[i]!) ?? []) {
        if (!e.targets.length || (!history && e.targets.some((t) => t.kind === "history"))) continue;
        const domain = this.domainOf(e);
        // The states on the way down to the targets. A parallel state there enters its other regions too.
        const way = new Set<Node>();
        for (const t of e.targets) for (let n: Node | undefined = t; n && !way.has(n); n = n.parent) way.add(n);
        for (const n of way) {
          activate(n);
          if (n.kind !== "parallel" || !isAncestorOrSelf(domain, n)) continue;
          for (const c of n.children.values()) if (!way.has(c)) enter(c);
        }
        for (const t of e.targets) enter(t);
      }
    }
    return { entered, active };
  }

  /**
   * Can the Chart end after it enters a state? One walk back from the ends. Each state has three
   * places: `enter` (the Chart enters it), `on` (the Chart is in it: its edges and those of each
   * state above it are there to take, and below a parallel state those of each region), and `below`
   * (the edges of it and of each state below it). Only the edges of `active` states count.
   */
  private canEnd(active: ReadonlySet<Node>): (n: Node) => boolean {
    const spots = new Map<Node, { enter: Spot; on: Spot; below: Spot }>();
    const all = [this.root, ...this.nodes];
    for (const n of all) spots.set(n, { enter: { before: [] }, on: { before: [] }, below: { before: [] } });
    const end: Spot = { before: [] };
    const lead = (from: Spot, to: Spot): void => void to.before.push(from);
    for (const n of all) {
      const { enter, on, below } = spots.get(n)!;
      const up = n.parent && spots.get(n.parent)!;
      if (up) {
        lead(on, up.on);
        lead(up.below, below);
      }
      if (n.kind === "parallel") lead(on, below);
      const initial = n.kind === "compound" ? n.children.get(n.state.initial ?? "") : undefined;
      if (initial) lead(enter, spots.get(initial)!.enter);
      else lead(enter, on);
      // A history state restores a state below its parent.
      if (n.kind === "history" && up) lead(enter, up.below);
      if (!active.has(n)) continue;
      const own: Spot = { before: [on, below] };
      if (this.endsAt(n, initial !== undefined)) lead(own, end);
      for (const e of this.edges.get(n) ?? []) {
        if (e.unresolved) lead(own, end);
        for (const t of e.targets) lead(own, spots.get(t)!.enter);
      }
    }
    const seen = new Set<Spot>([end]);
    for (const spot of seen) for (const b of spot.before) seen.add(b);
    return (n) => seen.has(spots.get(n)!.enter);
  }

  /** Is a state an end of the Chart, or one that the check for an end leaves to another line? */
  private endsAt(n: Node, hasInitial: boolean): boolean {
    if (n.kind === "final" && n.parent === this.root) return true;
    // A state whose children do not agree with its kind, and an Agent's Turn that nothing ends.
    if (n.kind === "compound" ? !hasInitial : n.kind !== "parallel" && n.children.size > 0) return true;
    if (this.endlessTurns.has(n)) return true;
    // `fail` ends the run, but not where an `onError` with no guard always catches it.
    return list(n.state.invoke).some(
      (inv) => inv.src === "fail" && !list(inv.onError).some((t) => typeof t === "string" || t.guard === undefined),
    );
  }

  // --- the walk: rules 3, 6, 7 and 8 per state -------------------------------------------------------

  private checkState(node: Node): void {
    const s = node.state;
    const doc = node.doc;
    this.checkStructure(node);
    const none = (why: string): EventScope => ({ kind: "none", why });

    (s.entry ?? []).forEach((a, i) =>
      this.checkAction(a, `${doc}.entry.${i}`, none("an entry action runs on entering the state")),
    );
    (s.exit ?? []).forEach((a, i) =>
      this.checkAction(a, `${doc}.exit.${i}`, none("an exit action runs on leaving the state")),
    );

    for (const [inv, path] of listAt(s.invoke, `${doc}.invoke`)) {
      const kind = this.srcKind(inv.src, `${path}.src`);
      if (kind) this.invokeKinds.set(inv, kind);
      if (inv.input !== undefined)
        this.checkRefs(inv.input, `${path}.input`, none("an invoke's input is resolved on entering the state"));
      if (kind) this.checkInvokeInput(inv, kind, path);
      const runs = kind === "effect" && this.isFunction(inv.src) ? "function" : kind;
      this.checkTransitions(inv.onDone, `${path}.onDone`, node, { kind: "done", src: inv.src, runs }, false);
      this.checkTransitions(inv.onError, `${path}.onError`, node, { kind: "error" }, false);
    }
    for (const [name, ts] of Object.entries(s.on ?? {})) {
      const path = `${doc}.on.${name}`;
      const scope = this.onScope(name, path);
      this.checkTransitions(ts, path, node, scope ?? { kind: "skip" }, false);
    }
    this.checkTransitions(s.always, `${doc}.always`, node, none("an `always` transition handles no event"), true);
    for (const [key, ts] of Object.entries(s.after ?? {})) {
      const path = `${doc}.after.${key}`;
      this.checkDelay(key, path);
      this.checkTransitions(ts, path, node, none("an `after` transition handles no event"), false);
    }
  }

  private checkOutput(value: ChartValue | undefined, path: string, scope: EventScope): void {
    if (value !== undefined) this.checkRefs(value, path, scope);
  }

  private checkTransitions(
    ts: ChartTransitions | undefined,
    path: string,
    source: Node,
    scope: EventScope,
    always: boolean,
  ): void {
    for (const [t, tpath] of listAt(ts, path)) {
      const obj = typeof t === "string" ? { target: t } : t;
      const targets: Node[] = [];
      let unresolved = false;
      for (const [target, p] of listAt(obj.target, typeof t === "string" ? tpath : `${tpath}.target`)) {
        const n = this.resolveTarget(target, source, p);
        if (n) targets.push(n);
        else unresolved = true;
      }
      if (obj.guard !== undefined) this.checkGuard(obj.guard, `${tpath}.guard`, scope);
      (obj.actions ?? []).forEach((a, i) => this.checkAction(a, `${tpath}.actions.${i}`, scope));
      const edge = {
        from: source,
        targets: [...new Set(targets)],
        unresolved,
        reenter: obj.reenter === true,
        doc: tpath,
      };
      const edges = this.edges.get(source);
      if (edges) edges.push(edge);
      else this.edges.set(source, [edge]);
      // An edge with a refused target is left out of the cycle check: it already has its line.
      if (always && !unresolved) {
        this.alwaysEdges.push({
          from: source,
          targets,
          guarded: obj.guard !== undefined,
          reenter: obj.reenter === true,
          doc: tpath,
        });
      }
    }
  }

  // --- rules 3 and 6: the parties -------------------------------------------------------------------

  /** Does a state invoke a party: an Agent (lent or minted) or a Gate? */
  private invokesParty(n: Node): boolean {
    return list(n.state.invoke).some((inv) => {
      const k = this.invokeKinds.get(inv);
      return k === "agent" || k === "minted" || k === "gate";
    });
  }

  /**
   * Can something end an Agent's Turn at `node`? A Turn ends when its state exits (an Agent's
   * invoke never settles, so its `onDone` never runs): by a Chart event handled at, above or below
   * the state (its modes, with no party-invoking state between), or by an `after`, an `always` or
   * another invoke's `onDone`/`onError` at or above it. Under a parallel state another region may
   * end it, which this walk does not follow, so it says yes there.
   */
  private endsTurn(node: Node): boolean {
    const handles = (n: Node): boolean => Object.keys(n.state.on ?? {}).some((k) => this.eventSchemas.has(k));
    const leaves = (n: Node): boolean =>
      n.state.after !== undefined ||
      n.state.always !== undefined ||
      list(n.state.invoke).some((inv) => {
        const k = this.invokeKinds.get(inv);
        return k !== "agent" && k !== "minted" && (inv.onDone !== undefined || inv.onError !== undefined);
      });
    for (let n: Node | undefined = node; n && n !== this.root; n = n.parent) {
      if (handles(n) || leaves(n) || n.parent?.kind === "parallel") return true;
    }
    const below = (n: Node): boolean =>
      [...n.children.values()].some((c) => !this.invokesParty(c) && (handles(c) || below(c)));
    return below(node);
  }

  /** The parties' rules, as `jr2Setup` applies them (ADR-0015), each with its path in the Chart. */
  private checkParties(): void {
    const agents = new Set<string>();
    const gates = this.gateIds;
    const slotStates = new Map<string, Node[]>();
    for (const node of this.nodes) {
      const invokes = listAt(node.state.invoke, `${node.doc}.invoke`);
      // A Gate's invoke id, as jr2Setup names an unnamed one: the state's key path.
      const key = node.doc
        .split(".")
        .filter((_s, i) => i % 2 === 1)
        .join(".");
      const unnamed = invokes.filter(([inv]) => this.invokeKinds.get(inv) === "gate" && inv.id === undefined).length;
      let ordinal = 0;
      for (const [inv, path] of invokes) {
        const kind = this.invokeKinds.get(inv);
        if (kind === "gate") gates.add(inv.id ?? (unnamed > 1 ? `${key}.${ordinal++}` : key));
        if (kind !== "agent" && kind !== "minted") continue;
        agents.add(inv.src);
        slotStates.set(inv.src, [...(slotStates.get(inv.src) ?? []), node]);
        if (inv.onDone !== undefined) {
          this.fail(
            6,
            `${path}.onDone: an Agent's Turn never settles, so this never runs; a Turn ends when the Agent picks one of the Chart's \`events\`: declare that pick in \`events\` and handle it in this state's \`on\``,
          );
        }
        const parallel = [node, ...this.descendants(node)].find((n) => n.kind === "parallel");
        if (parallel) {
          this.fail(
            6,
            `${parallel.doc}: a parallel state at or below Agent "${inv.src}"'s state (${node.doc}) is refused: a Turn takes one pick at a time; background work goes above the Agent's state`,
          );
        }
        if (!this.endsTurn(node)) {
          this.endlessTurns.add(node);
          this.fail(
            6,
            `${node.doc}: nothing ends Agent "${inv.src}"'s Turn: no state at, above or below it handles a Chart event (its Menu is empty), and no \`after\` leaves it; declare the pick that ends the Turn in \`events\` and handle it in this state's \`on\``,
          );
        }
      }
    }
    // One Agent, two Turns at once: one sender and one conversation cannot hold both.
    // One line for each Agent: every state of it that can be active with another of them.
    for (const [slot, states] of slotStates) {
      const clash = new Set<Node>();
      for (let i = 0; i < states.length; i++) {
        for (let j = i + 1; j < states.length; j++) {
          const [a, b] = [states[i]!, states[j]!];
          const together =
            a === b || isAncestorOrSelf(a, b) || isAncestorOrSelf(b, a) || nearestCommon(a, b)?.kind === "parallel";
          if (together) clash.add(a).add(b);
        }
      }
      if (clash.size === 0) continue;
      const docs = [...clash].map((n) => n.doc).join(", ");
      this.fail(
        6,
        `${docs}: Agent "${slot}" would run two Turns at once: these states invoke it and can be active together (in parallel regions, one inside the other, or one state twice); an Agent runs one Turn at a time: invoke another Agent in one of them`,
      );
    }
    for (const { id, path } of this.sentBys) {
      if (id.includes("{{")) {
        this.fail(3, `${path}: a sentBy id is a literal party name, never a reference`);
      } else if (!agents.has(id) && !gates.has(id)) {
        this.fail(
          3,
          `${path}: sentBy("${id}") names no party of this Chart; Agents it invokes: ${names([...agents])}; Gate invoke ids: ${names([...gates])}`,
        );
      }
    }
  }

  // --- rule 7: dataflow -----------------------------------------------------------------------------

  /** Note every reference of a value, checked once the walk has seen every write. `optionalOk`:
   * the value is one reference that a `set` or `append` writes only when it is there. */
  private checkRefs(value: unknown, path: string, scope: EventScope, optionalOk = false): void {
    for (const ref of referencesOf(value)) {
      this.refs.push({ ref, path, scope, optionalOk: optionalOk && isRef(value) });
    }
  }

  private checkAllRefs(): void {
    for (const r of this.refs) {
      const check = this.refCheck(r.ref, r.scope, 0);
      if (check && !(check.optional && r.optionalOk)) this.fail(7, `${r.path}: ${check.fault}`);
    }
  }

  /** Why a reference may resolve to nothing, or undefined when something always supplies it.
   * `optional`: the only fault is a field that may be absent. */
  private refCheck(ref: string, scope: EventScope, depth: number): RefCheck {
    const [root, ...rest] = pathSegments(ref);
    if (root === "context") {
      const supplied = this.contextSupplies(rest, depth);
      if (supplied === true) return undefined;
      // A write exists, from one field a pick may leave out: the line names the field and the
      // fix, because "supplied by nothing" hid it (measured: every miss of a planner that never
      // wrote `required`).
      if (supplied !== false) {
        return {
          fault: `${ref} is written only by \`${supplied.kind}\` at ${supplied.at}, from \`${supplied.source}\`, which the pick may leave out: ${supplied.why}; a field in the event's \`required\` is always there`,
        };
      }
      return {
        fault: `${ref} is supplied by nothing: it is not in the initial \`context\`, and no \`set\`, \`append\` or \`increment\` writes it (a write supplies its own path and the paths above it; below a \`set\`, only what its one reference supplies)`,
      };
    }
    if (root === "input") {
      const keys = this.options.inputKeys;
      if (keys === undefined) return undefined;
      if (!keys.includes(String(rest[0])))
        return { fault: `${ref} is not in the Chart's input; input keys: ${names([...keys])}` };
      if (rest.length > 1) {
        return {
          fault: `${ref}: the door knows the keys of the Chart's input, not what they hold; reference input.${String(rest[0])} whole`,
        };
      }
      return undefined;
    }
    // event
    switch (scope.kind) {
      case "none":
        return {
          fault: `${ref} has no event to read here: ${scope.why}; \`event\` is read on a transition that handles one`,
        };
      case "done":
        return rest.length === 1 && rest[0] === "output"
          ? undefined
          : {
              fault: `${ref}: an \`onDone\` transition supplies event.output, whole (the door does not know its shape)`,
            };
      case "error":
        return rest.length === 1 && rest[0] === "error"
          ? undefined
          : {
              fault: `${ref}: an \`onError\` transition supplies event.error, whole (a line jr2 writes that names the invoke; never the error's own message, ADR-0067)`,
            };
      case "mechanism": {
        const fields = MECHANISM_EVENTS[scope.name]!.fields;
        const f = String(rest[0]);
        if (!Object.hasOwn(fields, f) || rest.length > 1)
          return { fault: `${ref} is not a field of "${scope.name}"; fields: ${Object.keys(fields).join(", ")}` };
        if (!fields[f])
          return {
            fault: `${ref} is optional on "${scope.name}"; a reference reads a field that is always there`,
            optional: true,
          };
        return undefined;
      }
      case "skip":
        return undefined;
      case "event": {
        const first = String(rest[0]);
        if (first === "type" && rest.length === 1) return undefined;
        if (
          first === "sender" &&
          (rest.length === 1 || (rest.length === 2 && ["party", "id"].includes(String(rest[1]))))
        )
          return undefined;
        return this.schemaSupplies(this.eventSchemas.get(scope.name)!, rest, `event "${scope.name}"`, ref);
      }
    }
  }

  /**
   * Is a context path always there: in the initial context, at or above a path a write supplies,
   * or below a `set` whose one reference supplies the rest? True when something always supplies the
   * path; false when nothing writes it; or the one write that would, whose source a pick may leave
   * out (the first such write, in Chart order).
   *
   * The answer for one path at one depth is the same each time it is asked, so it is kept: with no
   * memo, K writes of one path from a reference of itself ask the same questions K^9 times, and a
   * Chart of 1 KiB held the event loop for minutes, at the door and again at each restore. The
   * depth is part of the key, so the memo gives exactly the answers of the walk with no
   * memo, and the walk cannot meet a path whose answer it is still finding.
   */
  private contextSupplies(rest: Array<string | number>, depth: number): ContextSupply {
    if (depth > MAX_NESTING) return false;
    const key = `${depth}:${rest.join(".")}`;
    const known = this.supplies.get(key);
    if (known !== undefined) return known;
    const answer = this.contextSuppliesOnce(rest, depth);
    this.supplies.set(key, answer);
    return answer;
  }

  /** The writes whose path starts at `first`, in Chart order; every write when there is none. */
  private writtenUnder(first: string | number | undefined): Door["written"] {
    if (first === undefined) return this.written;
    if (!this.writtenByFirst) {
      this.writtenByFirst = new Map();
      for (const w of this.written) {
        const k = String(w.path[0]);
        const ws = this.writtenByFirst.get(k);
        if (ws) ws.push(w);
        else this.writtenByFirst.set(k, [w]);
      }
    }
    return this.writtenByFirst.get(String(first)) ?? [];
  }

  private contextSuppliesOnce(rest: Array<string | number>, depth: number): ContextSupply {
    let v: unknown = this.chart.context ?? {};
    let inContext = true;
    for (const seg of rest) {
      if (typeof v !== "object" || v === null || !Object.hasOwn(v, seg)) {
        inContext = false;
        break;
      }
      v = (v as Record<string | number, unknown>)[seg];
    }
    if (inContext) return true;
    const isPrefix = (a: Array<string | number>, b: Array<string | number>) =>
      a.length <= b.length && a.every((s, i) => String(b[i]) === String(s));
    let optional: { kind: string; at: string; source: string; why: string } | undefined;
    // A write supplies a path at, above or below it: each shares the path's first segment.
    for (const w of this.writtenUnder(rest[0])) {
      const atOrAbove = isPrefix(rest, w.path);
      if (!atOrAbove && !(w.kind === "set" && isPrefix(w.path, rest))) continue;
      const source = w.kind === "increment" ? undefined : wholeRefOf(w.from);
      // A write from one reference that may be absent writes nothing then, so it supplies nothing.
      if (source !== undefined) {
        const check = this.refCheck(source, w.scope, depth + 1);
        if (check?.optional) {
          optional ??= { kind: w.kind, at: w.at, source, why: check.fault.split("; ")[0]! };
          continue;
        }
      }
      if (atOrAbove) return true;
      if (source === undefined) continue;
      const tail = rest.slice(w.path.length).map(String).join(".");
      if (this.refCheck(`${source}.${tail}`, w.scope, depth + 1) === undefined) return true;
    }
    return optional ?? false;
  }

  /** Is the path a required field, all the way down, of a payload's JSON Schema? A segment walks
   * the `properties` of an object schema, or an index below `minItems` of a list schema. */
  private schemaSupplies(
    schema: Record<string, unknown>,
    rest: Array<string | number>,
    what: string,
    ref: string,
  ): RefCheck {
    let node: Record<string, unknown> = schema;
    let optional = false;
    for (const seg of rest) {
      if (typeof seg === "string") {
        const props = node.properties as Record<string, Record<string, unknown>> | undefined;
        if ((node.type !== undefined && node.type !== "object") || typeof props !== "object" || props === null)
          return {
            fault: `${ref}: ${what}'s input has no object with fields here; a reference walks named fields: a pick's fields are at the top of \`event\`, as \`event.<field>\`, the fields its \`input\` schema declares`,
          };
        if (!Object.hasOwn(props, seg))
          return {
            fault: `${ref} is not a field of ${what}'s input; fields: ${names(Object.keys(props))}; a pick's fields are at the top of \`event\`, as \`event.<field>\``,
          };
        const required: string[] = Array.isArray(node.required) ? (node.required as string[]) : [];
        if (!required.includes(seg)) optional = true;
        node = props[seg]!;
      } else {
        const items = node.items as Record<string, unknown> | undefined;
        if (node.type !== "array" || typeof items !== "object" || items === null)
          return { fault: `${ref}: ${what}'s input has no list here; an integer indexes a list` };
        const min = typeof node.minItems === "number" ? node.minItems : 0;
        if (seg >= min)
          return {
            fault: `${ref}: the list in ${what}'s input may hold fewer than ${seg + 1} items (its minItems is ${min})`,
          };
        node = items;
      }
    }
    return optional
      ? {
          fault: `${ref} is optional in ${what}'s input (not in its \`required\`); a reference reads a required field (a \`set\` or \`append\` from it alone writes it when it is there)`,
          optional: true,
        }
      : undefined;
  }

  // --- rule 8: lent input shapes --------------------------------------------------------------------

  private checkInvokeInput(inv: ChartInvoke, kind: InvokeKind, path: string): void {
    const ipath = `${path}.input`;
    const input = inv.input;
    const isObject = typeof input === "object" && input !== null && !Array.isArray(input) && !("$ref" in input);
    if (kind === "machine") return;
    if (kind === "fail") return this.checkFailInput(input, isObject, ipath);
    if (kind === "gate") {
      if (input === undefined) return;
      if (!isObject) return this.fail(8, `${ipath}: a Gate's input is an object of gate (a name) and meta`);
      for (const key of Object.keys(input)) {
        if (key !== "gate" && key !== "meta") {
          this.fail(
            8,
            `${ipath}.${key}: a Gate's input takes gate and meta only; \`gate\` is the kit's Gate, which waits for an outside answer (a human, a webhook), not an Agent's Turn`,
          );
        }
      }
      const id = (input as Record<string, unknown>).gate;
      if (id !== undefined && (typeof id !== "string" || referencesOf(id).length)) {
        this.fail(8, `${ipath}.gate: a Gate's id is a literal name`);
      }
      return;
    }
    if (kind === "effect") {
      const logic = this.lent.actors[inv.src];
      const parts = isEffect(logic) ? logic.effect : undefined;
      const keys = parts ? inputKeysOf(parts) : undefined;
      if (keys === undefined && parts?.kind === "dispatch") {
        // A dispatch with no input schema has no keys to hold the Chart to: its input is the run's
        // body, and the callee's door is the check (ADR-0071). Its values are what any Effect's
        // input slot takes.
        if (input === undefined) return;
        if (!isObject) {
          return this.fail(
            8,
            `${ipath}: the lent dispatch "${inv.src}" takes an object, the run's body — the callee's door checks it`,
          );
        }
        for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
          if (typeof v !== "string" && !isRef(v))
            this.fail(8, `${ipath}.${k}: an Effect's input slot takes a string or a reference`);
        }
        return;
      }
      if (keys === undefined) {
        return this.fail(
          8,
          `${ipath}: the lent Effect "${inv.src}" has no input keys the door can read (an Open argv nobody bound)`,
        );
      }
      const shape = this.shapeHere(parts!);
      // A cut's `expect` is static, and a Chart cannot state it: an unstated one would let a planner's
      // name land on someone else's branch.
      if (parts?.kind === "command" && parts.cut && parts.cut.expect === undefined) {
        const fresh = this.lentNewCuts();
        this.fail(
          8,
          `${ipath}: the lent cut "${inv.src}" does not state \`expect\`, so a Chart cannot use it; ` +
            (fresh.length
              ? `use a lent cut with \`expect: "new"\`: ${names(fresh)}`
              : `the Open body must state it (\`worktree({ expect: "new" })\` would); ${this.lentText()}`),
        );
      }
      // A push publishes the branch of a cut's row, which stays in the run's ledger, so a Chart that
      // cuts and a later Chart that pushes are the same pair: the test is what is lent, not what this
      // Chart invokes.
      const force = this.lentForcePush();
      if (parts?.kind === "command" && parts.cut?.expect === "existing" && force !== undefined) {
        const fresh = this.lentNewCuts();
        this.fail(
          8,
          `${ipath}: the lent cut "${inv.src}" states \`expect: "existing"\` beside the lent force push "${force}", and together they can force-push any existing branch; ` +
            (fresh.length
              ? `use a lent cut with \`expect: "new"\`: ${names(fresh)}`
              : `this Open body lends no cut with \`expect: "new"\`, so a Chart cannot cut here (\`worktree({ expect: "new" })\` would); ${this.lentText()}`),
        );
      }
      if (input === undefined && shape.required.length === 0 && !shape.oneOf) return;
      const takes = shapeText(shape);
      if (!isObject) return this.fail(8, `${ipath}: the lent Effect "${inv.src}" takes an object: ${takes}`);
      const given = Object.keys(input);
      const missing = shape.required.filter((k) => !given.includes(k));
      const extra = given.filter((k) => !keys.includes(k));
      const ofOne = oneOfHolds(shape, given);
      if (missing.length || extra.length || !ofOne) {
        this.fail(
          8,
          `${ipath}: the lent Effect "${inv.src}" takes ${takes}` +
            (missing.length ? `; missing: ${missing.join(", ")}` : "") +
            (extra.length ? `; not its input: ${extra.join(", ")}` : "") +
            (extra.length && keysUnknown(logic)
              ? " (it states no `input` schema with named keys, so a Chart can give it no other key)"
              : "") +
            (!ofOne ? `; give one of ${shape.oneOf!.join(", ")}` : ""),
        );
      }
      if (parts?.kind === "command" && parts.cut && given.includes("detach") && given.includes("from")) {
        this.fail(8, `${ipath}: a detached cut takes no \`from\``);
      }
      if (parts?.kind === "command" && parts.cut && given.includes("handoff") && given.includes("from")) {
        this.fail(8, `${ipath}: a cut at a Handoff takes no \`from\``);
      }
      for (const k of given.filter((g) => keys.includes(g))) {
        const v = (input as Record<string, unknown>)[k];
        // A Handoff is a reference: the invoke checks its shape, and the cut checks it against the
        // run's ledger (ADR-0080).
        if (shape.values?.includes(k)) continue;
        if (shape.commits?.includes(k) && typeof v === "string" && !referencesOf(v).length && !isCommitId(v)) {
          this.fail(8, `${ipath}.${k}: "${echoed(v)}" is not a full commit id; write one: ${COMMIT_ID_FORM}`);
          continue;
        }
        if (shape.handoffs?.includes(k)) {
          if (!isRef(v)) this.fail(8, `${ipath}.${k}: a cut's Handoff is a reference, such as "{{context.handoff}}"`);
        } else if (typeof v !== "string" && !isRef(v))
          this.fail(8, `${ipath}.${k}: an Effect's input slot takes a string or a reference`);
        else if ((k === "worktree" || k === "path") && typeof v === "string") this.checkLiteralPath(v, `${ipath}.${k}`);
      }
      return;
    }
    this.checkAgentInput(inv.src, kind, input, isObject, ipath);
  }

  /** An Effect's shape here: where the door knows the Workspace has Repo Slots, `worktree` is
   * required on what can name one. Elsewhere the start says so (`drive`). */
  private shapeHere(parts: Parameters<typeof inputShapeOf>[0]): InputShape {
    const shape = inputShapeOf(parts)!;
    if (!this.options.repoSlots?.length || !shape.optional.includes("worktree")) return shape;
    return {
      ...shape,
      required: [...shape.required, "worktree"],
      optional: shape.optional.filter((k) => k !== "worktree"),
    };
  }

  /** The lent Effects, each with its parts. */
  private lentEffects(): Array<{ name: string; parts: Parameters<typeof inputShapeOf>[0] }> {
    return this.lends.effects.flatMap((name) => {
      const logic = this.lent.actors[name];
      return isEffect(logic) ? [{ name, parts: logic.effect }] : [];
    });
  }

  /** The name of a lent push that forces, if one is lent. */
  private lentForcePush(): string | undefined {
    return this.lentEffects().find(({ parts }) => parts.kind === "push" && parts.force)?.name;
  }

  /** The names of the lent cuts that make only a new branch. */
  private lentNewCuts(): string[] {
    return this.lentEffects()
      .filter(({ parts }) => parts.kind === "command" && parts.cut?.expect === "new")
      .map(({ name }) => name);
  }

  /** A literal Worktree path: a wrong slot costs no pod. A path with a reference waits for its start. */
  private checkLiteralPath(value: string, path: string): void {
    if (referencesOf(value).length) return;
    const parts = worktreePathParts(value);
    const slots = this.options.repoSlots;
    if (parts === undefined || /^[.-]/.test(parts.name)) {
      this.fail(8, `${path}: ${echoedValue(value)} is not a Worktree path: /work/<slot>/<name>`);
    } else if (slots !== undefined && !slots.includes(parts.slot)) {
      this.fail(8, `${path}: "${value}" names no Repo Slot of this Workspace; its Repo Slots: ${names([...slots])}`);
    }
  }

  /** A literal `cwd`, see {@link slotFolderFault}. A `cwd` with a reference waits for its value: the
   * Open body asks the same question when the Turn starts. */
  private checkCwd(value: string, path: string): void {
    if (referencesOf(value).length) return;
    const fault = slotFolderFault(value, this.options.repoSlots ?? []);
    if (fault !== undefined) this.fail(8, `${path}: ${fault}`);
  }

  /** The input of `fail` (ADR-0073): `{ reason, detail? }`, `reason` a text for a person (a string
   * or a reference), `detail` any value. */
  private checkFailInput(input: unknown, isObject: boolean, ipath: string): void {
    if (!isObject) {
      return this.fail(8, `${ipath}: \`fail\` takes { reason, detail? }: reason is a text for a person`);
    }
    for (const key of Object.keys(input as Record<string, unknown>)) {
      if (key !== "reason" && key !== "detail") {
        this.fail(8, `${ipath}.${key}: \`fail\` takes reason and detail only`);
      }
    }
    const reason = (input as Record<string, unknown>).reason;
    if (reason === undefined) this.fail(8, `${ipath}.reason: \`fail\` needs a reason, a text for a person`);
    else if ((typeof reason !== "string" || reason === "") && !isRef(reason)) {
      this.fail(8, `${ipath}.reason: a reason is a string that is not empty, or a reference`);
    }
  }

  /** Does this Agent read `/work`? A `workspace: "none"` one frames nothing. */
  private worksInWorkspace(src: string, kind: "agent" | "minted"): boolean {
    if (kind === "agent") {
      const logic = this.lent.actors[src] as { definition?: { workspace?: unknown } } | undefined;
      return logic?.definition?.workspace !== "none";
    }
    return (this.chart.agents?.[src] as { workspace?: unknown } | undefined)?.workspace !== "none";
  }

  /**
   * An Agent invoke's input is a Turn's Frame and Dials (ADR-0057): `prompt` (a string), and
   * optionally `cwd`, `continue: true`, a `model` the Open body allows, and a `thinkingLevel`.
   * A Chart carries no url (ADR-0070): a Turn's placement, `endpoint` or `sandbox`, is refused by
   * name, and the Open body places each Turn from its own input.
   */
  private checkAgentInput(
    src: string,
    kind: "agent" | "minted",
    input: unknown,
    isObject: boolean,
    ipath: string,
  ): void {
    const who = kind === "agent" ? `the lent Agent "${src}"` : `the Chart's Agent "${src}"`;
    if (!isObject) return this.fail(8, `${ipath}: ${who} takes an object with a \`prompt\``);
    const obj = input as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if ((PLACEMENT_INPUT_KEYS as readonly string[]).includes(key)) {
        this.fail(
          8,
          `${ipath}.${key}: a Chart names no placement; the Open body places each Turn its Chart starts (ADR-0070)`,
        );
      } else if (!(AGENT_INPUT_KEYS as readonly string[]).includes(key)) {
        this.fail(
          8,
          `${ipath}.${key}: not an Agent's Turn input; it takes prompt, and cwd, continue, model, thinkingLevel`,
        );
      }
    }
    if (obj.prompt === undefined) this.fail(8, `${ipath}: ${who} takes a \`prompt\``);
    else if (typeof obj.prompt !== "string")
      this.fail(8, `${ipath}.prompt: a prompt is a string (placeholders inside it are fine)`);
    if (obj.cwd !== undefined && typeof obj.cwd !== "string") this.fail(8, `${ipath}.cwd: a cwd is a string`);
    if (obj.cwd === undefined && this.options.repoSlots?.length && this.worksInWorkspace(src, kind)) {
      this.fail(
        8,
        `${ipath}: ${who} works under a Workspace with Repo Slots, and a Turn there says where: \`cwd\` is a Worktree, or "/work"`,
      );
    }
    if (typeof obj.cwd === "string" && this.worksInWorkspace(src, kind)) this.checkCwd(obj.cwd, `${ipath}.cwd`);
    if (obj.continue !== undefined && obj.continue !== true)
      this.fail(8, `${ipath}.continue: \`continue\` is true or absent`);
    if (obj.model !== undefined) {
      if (typeof obj.model !== "string" || referencesOf(obj.model).length) {
        this.fail(
          8,
          `${ipath}.model: a model is a literal the Open body allows; allowed: ${names(this.decl.allows.models)}`,
        );
      } else if (!this.decl.allows.models.includes(obj.model)) {
        this.fail(
          8,
          `${ipath}.model: "${obj.model}" is not a model this Open body allows; allowed: ${names(this.decl.allows.models)}`,
        );
      }
    }
    if (obj.thinkingLevel !== undefined && !(THINKING as readonly unknown[]).includes(obj.thinkingLevel)) {
      this.fail(8, `${ipath}.thinkingLevel: one of ${THINKING.join(", ")}`);
    }
  }
}

/**
 * The JSON Schema keywords a Chart event's payload may use (ADR-0070, rule 4). The Orchestrator
 * checks every pick against this schema in its own process, before the Allowed check, so a keyword
 * whose cost the door cannot bound is refused by name: `pattern` (a backtracking regex),
 * `patternProperties`, `$ref`, the combinators and the conditionals. It is also the subset a
 * dispatch's slot schema and its callee's door are compared within (ADR-0071, door-compat.ts).
 */
export const PAYLOAD_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "additionalProperties",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);

/**
 * The faults of an event's payload schema, before zod reads it: every keyword not in
 * {@link PAYLOAD_KEYWORDS}, a list-form `items`, and a top-level field named `type`, which would let
 * the payload name the event a Chart receives (registration.ts builds `{ type, ...payload }`).
 */
function payloadSchemaFaults(schema: unknown): Array<{ path: PropertyKey[]; message: string }> {
  const out = subsetFaults(
    schema,
    (key) =>
      `"${key}" is not a keyword a Chart event's payload may use; it may use ${[...PAYLOAD_KEYWORDS].join(", ")}`,
  );
  const props = (schema as { properties?: unknown } | null)?.properties;
  if (typeof props === "object" && props !== null && Object.hasOwn(props, "type")) {
    out.push({
      path: ["properties", "type"],
      message: "a payload field named `type` is refused: jr2 writes the event's type, and the payload never names it",
    });
  }
  return out;
}

/**
 * The faults of a door's JSON Schema, or of a dispatch slot's (ADR-0071): every keyword not in
 * {@link PAYLOAD_KEYWORDS} and a list-form `items` — the payload rules without the Chart's own one
 * (a field named `type` is a door's to have). A schema with a fault is reported "not compared":
 * outside the subset, a comparison would be a guess.
 */
export function doorSchemaFaults(schema: unknown): Array<{ path: PropertyKey[]; message: string }> {
  return subsetFaults(
    schema,
    (key) => `"${key}" is outside the JSON Schema subset jr2 compares (${[...PAYLOAD_KEYWORDS].join(", ")})`,
  );
}

/** The subset's faults: `outside` words the fault of a keyword not in it, for whose rule it is. */
function subsetFaults(
  schema: unknown,
  outside: (key: string) => string,
): Array<{ path: PropertyKey[]; message: string }> {
  const out: Array<{ path: PropertyKey[]; message: string }> = [];
  const walk = (node: unknown, path: PropertyKey[]): void => {
    if (typeof node === "boolean" && path.length && path[path.length - 1] === "additionalProperties") return;
    if (typeof node !== "object" || node === null || Array.isArray(node)) {
      out.push({ path, message: "a schema here is an object" });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "$schema" && path.length === 0) continue;
      if (!PAYLOAD_KEYWORDS.has(key)) {
        out.push({
          path: [...path, key],
          message: outside(key),
        });
        continue;
      }
      if (key === "properties") {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          out.push({ path: [...path, key], message: "`properties` is an object of schemas" });
          continue;
        }
        for (const [field, sub] of Object.entries(value)) walk(sub, [...path, key, field]);
      } else if (key === "items") {
        if (Array.isArray(value)) out.push({ path: [...path, key], message: "`items` is one schema, not a list" });
        else walk(value, [...path, key]);
      } else if (key === "additionalProperties") {
        walk(value, [...path, key]);
      }
    }
  };
  walk(schema, []);
  return out;
}

/** A reference's fault, or undefined when it is always supplied. `optional`: the one fault is a
 * field that may be absent, which a `set` or `append` from it alone may read. */
type RefCheck = { fault: string; optional?: true } | undefined;
/** What {@link Door.contextSupplies} finds for one path. */
type ContextSupply = boolean | { kind: string; at: string; source: string; why: string };

/** The nearest state at or above both `a` and `b`. */
function nearestCommon(a: Node, b: Node): Node | undefined {
  for (let n: Node | undefined = a; n; n = n.parent) if (isAncestorOrSelf(n, b)) return n;
  return undefined;
}

/** Is `a` the state `b` or a state above it? */
function isAncestorOrSelf(a: Node, b: Node): boolean {
  for (let n: Node | undefined = b; n; n = n.parent) if (n === a) return true;
  return false;
}
