// The address of a function (ADR-0090): the workflow file, and the path of its slot from the Machine that the file exports.
// The Orchestrator names a Script or a Query to a pod by it. The pod imports the same file and walks the same path.
//
// THE TWO WALKS READ ONE TABLE. `slotsOf` gives the slots of one Machine, each with its steps. `addressesOf` walks from it
// to each function, and `functionAt` follows the steps of one address in it. So a slot that has an address leads back to
// the same function, and a new kind of slot is added in one place.
//
// The slots, by their steps:
//
//   { actor: key }          a key of the `actors` of a Machine: a Script, a Query, or a child Machine, which the walk goes
//                           into. The body of a `workspace()` is one, with its key (`body`)
//   { actor: key }, "look"  the read of the look of a Gate slot (ADR-0011)
//   { effect: key }         a Script or a Query that the Machine lends to a Chart in `lends.effects` (ADR-0070)
//   "source"                the read of the Source of a Pool (ADR-0017)
//   "worker"                the worker Machine of a Pool
//
// The other actors of a Pool are the Pool's own, so its slots have these two steps and no `actor`.
//
// A Machine that is reached two times is walked one time, at its shortest path. One definition can be at two slots, and
// each slot then has its own address. That is no fault: each address leads to the same definition, so a caller that looks
// an address up by the definition can take any of them.
//
// A function has NO address when no key leads to it: an Effect, or the Machine around it, that is written directly in an
// `invoke` or in a `spawnChild`; or a definition that a function makes at run time, which no walk can see. The second one
// is refused when it starts, because no address of its run has its definition.

import type { AnyStateMachine, StateNode } from "xstate";
import { functionOf, type FunctionDefinition } from "../effects/function-effect.ts";
import type { QueryParts } from "../effects/query-effect.ts";
import type { ScriptParts } from "../effects/script-effect.ts";
import { FunctionAddressShape, type AddressStep, type FunctionAddress } from "../effects/function-wire.ts";
import { isBoundLook, isGateSlot } from "./gate.ts";
import { openBodiesOf } from "./open-body.ts";
import { asMachine, wrapperBodyOf } from "./parts.ts";
import { isStandingPool } from "./pool.ts";

/** A Script or a Query of an exported Machine, with its address. `definition` has its kind. */
export type AddressedFunction = { readonly address: FunctionAddress; readonly definition: FunctionDefinition };

/** The plain data of a slot of a Script or of a Query. */
type FunctionParts = ScriptParts | QueryParts;

/** One slot of a Machine: the steps to it, and what it holds. `again`: another slot of this list has the same key, and is
 * the one that `addressesOf` gives. */
type Slot = { readonly steps: readonly AddressStep[]; readonly logic: unknown; readonly again?: true };

/** Is this Machine one that `pool()` made? Its actors are the Pool's own, under the Pool's names. */
const isPool = (machine: AnyStateMachine): boolean => wrapperBodyOf(machine) === "worker" || isStandingPool(machine);

const actorsOf = (machine: AnyStateMachine): Record<string, unknown> =>
  (machine.implementations?.actors ?? {}) as Record<string, unknown>;

/** The slots of one Machine that can lead to a function. */
function slotsOf(machine: AnyStateMachine): Slot[] {
  const actors = actorsOf(machine);
  if (isPool(machine)) {
    return [
      { steps: ["source"], logic: actors.read },
      { steps: ["worker"], logic: actors.worker },
    ];
  }
  const lent = new Set(openBodiesOf(machine).flatMap(({ logic }) => logic.openBody.lends.effects ?? []));
  return Object.entries(actors).flatMap(([key, logic]): Slot[] => {
    const own: Slot = { steps: [{ actor: key }], logic };
    if (isGateSlot(logic)) {
      const { look } = logic.gateSlot;
      return isBoundLook(look) ? [{ steps: [{ actor: key }, "look"], logic: look.read }] : [];
    }
    if (!lent.has(key) || functionOf(logic) === undefined) return [own];
    // The Machine that lends the slot can invoke it too, by the same key.
    return [
      { steps: [{ effect: key }], logic },
      { ...own, again: true },
    ];
  });
}

/** Each Script and each Query that has an address in the Machine that `file` exports, the shortest paths first. `file` is
 * relative to the root of the Assembly: `workflows/release.ts`. */
export function addressesOf(machine: AnyStateMachine, file: string): AddressedFunction[] {
  return walk(machine, file).found;
}

/**
 * Why a Script or a Query of the Machine that `file` exports has no address: one line for each, with what the author
 * writes. Empty when each one has an address. `jr2 check` prints them.
 */
export function addressFaults(machine: AnyStateMachine, file: string): string[] {
  const { walked, faults } = walk(machine, file);
  for (const reached of [...walked]) faults.push(...unnamedIn(reached, walked));
  return faults;
}

/** The function at an address: what the pod runs, from the exports of the workflow file that it imported, or why the
 * address leads to none. `effect` is the plain data of its slot, which has each option with its default. */
export function functionAt(
  exportsOfTheFile: unknown,
  address: FunctionAddress,
): { readonly definition: FunctionDefinition; readonly effect: FunctionParts } | { readonly fault: string } {
  const root = asMachine((exportsOfTheFile as { machine?: unknown } | null | undefined)?.machine);
  if (root === undefined) return { fault: `${address.file} exports no Machine as \`machine\` (ADR-0015)` };
  let machine = root;
  let rest: readonly AddressStep[] = address.path;
  for (;;) {
    const slot = slotsOf(machine).find(({ steps }) => steps.every((step, i) => sameStep(step, rest[i])));
    const nowhere = `${addressText(address)}: no slot of machine "${machine.id}" is at ${stepsText(rest) || "its end"}`;
    if (slot === undefined) return { fault: `${nowhere}, so no function is there (ADR-0090)` };
    rest = rest.slice(slot.steps.length);
    const definition = functionOf(slot.logic);
    if (definition !== undefined && rest.length === 0) {
      return { definition, effect: (slot.logic as { readonly effect: FunctionParts }).effect };
    }
    const child = definition === undefined ? asMachine(slot.logic) : undefined;
    if (child === undefined || rest.length === 0) {
      return { fault: `${addressText(address)}: the address leads to no Script and no Query (ADR-0090)` };
    }
    machine = child;
  }
}

/** An address as a person reads it: `workflows/triage.ts: worker → ci → look`. */
export const addressText = ({ file, path }: FunctionAddress): string => `${file}: ${stepsText(path)}`;

const stepText = (step: AddressStep): string =>
  typeof step === "string" ? step : "actor" in step ? step.actor : `${step.effect} (lent)`;
const stepsText = (path: readonly AddressStep[]): string => path.map(stepText).join(" → ");

function sameStep(a: AddressStep, b: AddressStep | undefined): boolean {
  if (b === undefined || typeof a === "string" || typeof b === "string") return a === b;
  return "actor" in a ? "actor" in b && a.actor === b.actor : "effect" in b && a.effect === b.effect;
}

/** The walk to each function, over the shortest paths first: the functions with an address, the Machines that it went into,
 * and a fault for each function whose steps make no address. */
function walk(
  root: AnyStateMachine,
  file: string,
): { found: AddressedFunction[]; walked: Set<AnyStateMachine>; faults: string[] } {
  const found: AddressedFunction[] = [];
  const faults: string[] = [];
  const walked = new Set([root]);
  // A `for` over an array sees what is pushed while it goes, so this is a queue.
  const queue: { machine: AnyStateMachine; path: readonly AddressStep[] }[] = [{ machine: root, path: [] }];
  for (const { machine, path } of queue) {
    for (const { steps, logic, again } of slotsOf(machine)) {
      if (again) continue;
      const to = [...path, ...steps];
      const definition = functionOf(logic);
      const child = definition === undefined ? asMachine(logic) : undefined;
      if (child !== undefined && !walked.has(child)) {
        walked.add(child);
        queue.push({ machine: child, path: to });
      }
      if (definition === undefined) continue;
      const read = FunctionAddressShape.safeParse({ file, path: to });
      if (read.success) {
        found.push({ address: read.data, definition });
        continue;
      }
      const said = read.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
      faults.push(
        `${nameOf(definition)} at ${stepsText(to)} of ${JSON.stringify(file)} has no address: ${said} — a workflow file ` +
          "is in workflows/, a slot has a name, and at most 64 steps lead to it (ADR-0090)",
      );
    }
  }
  return { found, walked, faults };
}

const nameOf = (definition: FunctionDefinition): string => (definition.kind === "script" ? "a Script" : "a Query");

/** A fault for each function that this Machine holds where no key leads to it. `walked`: the Machines that have a path; a
 * Machine that is found here is added, so that one fault says it one time. */
function unnamedIn(machine: AnyStateMachine, walked: Set<AnyStateMachine>): string[] {
  const faults: string[] = [];
  const next = isPool(machine) ? functionOf(actorsOf(machine).next) : undefined;
  if (next !== undefined) {
    faults.push(
      `machine "${machine.id}": the \`next\` of its Source is ${nameOf(next)}, which has no address there — a Source reads ` +
        "with a Query in `read`: source({ read: <query>, items }) (ADR-0017, ADR-0090)",
    );
  }
  const visit = (node: StateNode<any, any>): void => {
    for (const { logic, how } of directIn(node)) {
      for (const definition of functionsBelow(logic, walked)) {
        const made = definition.kind === "script" ? "script(...)" : "query(...)";
        const what = functionOf(logic) !== undefined ? made : "<machine>";
        faults.push(
          `machine "${machine.id}": state "${node.id}" ${how} ${functionOf(logic) !== undefined ? "" : "a Machine that has "}` +
            `${nameOf(definition)} with no key of actors, so the function has no address and no pod can find it — write ` +
            `actors: { <name>: ${what} }, and name it: ${how === "invokes" ? 'src: "<name>"' : 'spawnChild("<name>")'} (ADR-0090)`,
        );
      }
    }
    for (const child of Object.values(node.states as Record<string, StateNode<any, any>>)) visit(child);
  };
  visit(machine.root);
  return faults;
}

/** The logic that a state holds with no key: what an `invoke` or a `spawnChild` action has directly. xstate gives an
 * invoke a key of its own and keeps the logic on the raw config alone. A spawn in an `enqueueActions` leaves no trace. */
function directIn(node: StateNode<any, any>): { logic: unknown; how: "invokes" | "spawns" }[] {
  const direct = (value: unknown): value is object => typeof value === "object" && value !== null;
  const invokes = [node.config.invoke ?? []].flat() as { src?: unknown }[];
  const actions = [
    ...node.entry,
    ...node.exit,
    ...[...node.transitions.values()].flat().flatMap((transition) => transition.actions),
  ] as { type?: unknown; src?: unknown }[];
  return [
    ...invokes.flatMap(({ src }) => (direct(src) ? [{ logic: src, how: "invokes" as const }] : [])),
    ...actions.flatMap((action) =>
      action?.type === "xstate.spawnChild" && direct(action.src) ? [{ logic: action.src, how: "spawns" as const }] : [],
    ),
  ];
}

/** Each function that this logic is, or that a Machine below it has, when no path leads to that Machine. */
function functionsBelow(logic: unknown, walked: Set<AnyStateMachine>): FunctionDefinition[] {
  const definition = functionOf(logic);
  if (definition !== undefined) return [definition];
  const machine = asMachine(logic);
  if (machine === undefined || walked.has(machine)) return [];
  walked.add(machine);
  return [
    ...slotsOf(machine).flatMap((slot) => (slot.again ? [] : functionsBelow(slot.logic, walked))),
    ...everyNode(machine.root).flatMap((node) => directIn(node).flatMap((d) => functionsBelow(d.logic, walked))),
  ];
}

const everyNode = (node: StateNode<any, any>): StateNode<any, any>[] => [
  node,
  ...Object.values(node.states as Record<string, StateNode<any, any>>).flatMap(everyNode),
];
