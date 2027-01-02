// The machine doc, as `GET /workflows/:name/machine` serves it: types only, so that a module with no
// DOM can read one.
//
// Mirrors machine-doc.ts (the server's serializer) the way store.ts mirrors `RunObservation`: the
// Console typechecks as its own DOM project, so the wire shape is restated here rather than
// imported across the Node boundary.

import type { Seat } from "./store.ts";

/** One transition of the Machine, id-addressed at both ends — mirrors `MachineTransitionDoc`. */
export type MachineTransitionDoc = {
  source: string;
  /** Target state ids; empty = targetless (self/internal) transition. */
  targets: string[];
  event: string;
  label: string;
  guard?: string;
  /** What the author says of this transition. */
  description?: string;
  kind: "event" | "always" | "after" | "done" | "error";
};

/** The plain data of an Effect's slot — mirrors `EffectDoc`, with the fields that the page shows. */
export type EffectDoc =
  | { kind: "command"; argv: string[]; timeoutMs: number }
  | { kind: "http"; method: string; target: string; timeoutMs: number }
  | { kind: "push"; timeoutMs: number }
  | { kind: "dispatch"; workflow: string; wait: boolean; target?: string; timeoutMs: number }
  | {
      kind: "mcp";
      op: "call" | "read" | "prompt";
      server: string;
      tool?: string;
      uri?: string;
      prompt?: string;
      timeoutMs?: number;
    }
  | { kind: "script"; timeoutMs: number; code?: string }
  | { kind: "query"; calls?: Array<{ name: string; effect: EffectDoc }>; timeoutMs: number; code?: string };

/** The code of one Script or Query (ADR-0090), off `GET /workflows/:name/code` or `GET /runs/:id/code` — mirrors
 *  `FunctionCode`. The `code` of an {@link EffectDoc} is its id there. */
export type FunctionCode = { text: string; file?: string; line?: number };

/** The ids of the code of each Script and Query of a doc. */
export function codeIdsOf(doc: MachineDoc): string[] {
  const inState = (s: MachineStateDoc): string[] => [
    ...s.invoke.flatMap(({ effect: e }) =>
      (e?.kind === "script" || e?.kind === "query") && e.code !== undefined ? [e.code] : [],
    ),
    ...s.children.flatMap((c) => (c.machine ? inState(c.machine.root) : [])),
    ...s.states.flatMap(inState),
  ];
  return inState(doc.root);
}

/** One state of the Machine; `states` nests in document order — mirrors `MachineStateDoc`. */
export type MachineStateDoc = {
  id: string;
  /** Relative key — the segment that appears in a run's `status.value`. */
  key: string;
  type: "atomic" | "compound" | "parallel" | "final" | "history";
  initial?: string;
  /** `agent`: the slot is an Agent, and `src` its name. `effect`: the slot is an Effect. `fail`: the
   *  state can fail the run (ADR-0073). */
  invoke: Array<{ id: string; src: string; agent?: true; fail?: true; effect?: EffectDoc }>;
  tags: string[];
  description?: string;
  states: MachineStateDoc[];
  /** The child MACHINES this state runs — see {@link ChildMachineDoc}. */
  children: ChildMachineDoc[];
  opaqueActions?: boolean;
};

/** A child Machine reached from a state. `src` is the JOIN KEY: it matches a live `RunChild.src`
 *  exactly, which is how run state hangs under the right subgraph — mirrors `ChildMachineDoc`. */
export type ChildMachineDoc = {
  src: string;
  label: string;
  via: "invoke" | "spawn";
  /** The child's own structure. Absent iff `recursive`. */
  machine?: MachineBodyDoc;
  recursive?: true;
};

/** One event a Machine declares — its Vocabulary entry (ADR-0011) — mirrors `MachineEventDoc`. */
export type MachineEventDoc = {
  name: string;
  description?: string;
  /** Absent: each writing's state decides who may send it (ADR-0015). */
  audience?: "agent" | "external" | "any";
  /** The def's input schema as JSON Schema. */
  input: unknown;
};

/** One Machine's structure, independent of what NAMES it — mirrors `MachineBodyDoc`. */
export type MachineBodyDoc = {
  id: string;
  root: MachineStateDoc;
  transitions: MachineTransitionDoc[];
  /** The events THIS Machine declares, and only this one (ADR-0049): a nested Machine's ride its
   *  own body doc, because event names are scoped to the Machine that declared them. */
  events: MachineEventDoc[];
  /** Who may send what, per state (ADR-0015) — mirrors `MachineSeat`. */
  seats: Seat[];
  /** What the build found legal and suspect (ADR-0015). */
  warnings: string[];
};

/** The serialized structure of a workflow's Machine — mirrors `MachineDoc`. */
export type MachineDoc = MachineBodyDoc & {
  workflow: string;
  /** States whose child list may be incomplete (enqueueActions closures) — surfaced as a notice. */
  opaqueStates?: string[];
  /** A run's doc only: each bound Chart it could not draw, and why (ADR-0070) — surfaced as a notice. */
  chartsNotDrawn?: Array<{ path: string; src: string; reason: string }>;
};

/** One live child actor as the observation band reports it — `ObservedRun.children`, deepened
 *  (store.ts keeps the field loose; the canvas and places.ts walk it). */
export type RunChild = {
  id: string;
  src: string;
  status: string;
  value: unknown;
  children: RunChild[];
};
