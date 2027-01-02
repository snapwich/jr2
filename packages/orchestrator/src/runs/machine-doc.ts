// Serialize a workflow's Machine for the Console (`GET /workflows/:name/machine`). Walks the
// live StateNode tree (`machine.root`) rather than `machine.definition`/`toJSON()` — those carry
// entry/exit actions and output mappers as functions, which don't survive JSON. The DTO here is
// pure data: the nested state tree drives the renderer's containment, the flat transition list its
// edges. Structure doesn't depend on which actors fill the named slots, so the registered Machine
// (before any test-seam `.provide()` — ADR-0015) is the right thing to serialize.
//
// A workflow's real work usually happens in CHILD machines (`coding`'s whole feature pipeline is a
// `spawnChild`), so the walk descends into them too — one `MachineBodyDoc` per child, attached to
// the state that runs it. Each carries the `src` a live child actor reports, which is how the page
// hangs run state under the right subgraph.
//
// Vocabulary is attributed the same way: each `MachineBodyDoc` carries the events ITS Machine
// declares (ADR-0011, ADR-0049), never one flattened root list. Two Machines in one doc may
// declare the same name with different payloads — that is legal, and only a per-Machine listing
// can report it honestly.

import type { AnyStateMachine, StateNode, TransitionDefinition } from "xstate";
import { z } from "zod";
import type { EventAudience } from "../turns/define-event.ts";
import { argvText, isEffect, targetText, type EffectParts } from "../effects/effect.ts";
import { codeOf, type FunctionCode } from "../assembly/function-code.ts";
import { functionOf } from "../effects/function-effect.ts";
import { isAgent } from "../turns/agent.ts";
import { isFailSlot } from "../turns/fail.ts";
import { loadWarningsOf, seatsOf, vocabularyOf, type MachineSeat } from "../turns/vocabulary.ts";
import { open } from "../turns/open.ts";

/** One transition of the Machine, id-addressed at both ends. */
export type MachineTransitionDoc = {
  /** Source state id. */
  source: string;
  /** Target state ids; empty = targetless (self/internal) transition. */
  targets: string[];
  /** The raw event descriptor (`""` for always/eventless). */
  event: string;
  /** Display label, precomputed here so the renderer stays dumb. */
  label: string;
  /** Normalized guard name, if guarded. */
  guard?: string;
  /** xstate's own transition `description`, as authored: what this writing does, where one name
   * has writings that differ (ADR-0015's "one def, one meaning"). */
  description?: string;
  kind: "event" | "always" | "after" | "done" | "error";
};

/** An Effect slot's parts, as the doc carries them (ADR-0067): a command's argv (an argv slot reads
 * `<name>`) and its timeout. Its input names its Worktree, so the doc does not (ADR-0075). */
export type EffectDoc =
  | { kind: "command"; argv: string[]; timeoutMs: number; secrets?: string[]; pin?: true }
  /** An http Effect (ADR-0068): its method, its fixed target, the secrets it names — never a value
   * — and `file` when its body is a Worktree file (ADR-0067). */
  | {
      kind: "http";
      method: string;
      target: string;
      secrets: string[];
      timeoutMs: number;
      idempotent: boolean;
      file?: true;
    }
  /** A push (ADR-0067): which options the author set. */
  | { kind: "push"; sign: boolean; squash: boolean; force: boolean; pin: boolean; timeoutMs: number; slot?: string }
  /** A dispatch (ADR-0071): the Workflow it starts a run of, whether it waits, and the other
   * Orchestrator's origin (`<open>` while a package leaves it Open); no target is this Orchestrator.
   * The token's secret is named on the parts, never here: the target is what a reader routes on. */
  | { kind: "dispatch"; workflow: string; wait: boolean; target?: string; timeoutMs: number }
  /** An mcp Effect (ADR-0079): what it asks of which server, by the server's name in the `mcp`
   * block (`<open>` while a package leaves it Open), and the author's timeout, when it set one. */
  | {
      kind: "mcp";
      op: "call" | "read" | "prompt";
      server: string;
      tool?: string;
      uri?: string;
      prompt?: string;
      timeoutMs?: number;
      idempotent: boolean;
    }
  /** A Script (ADR-0090): if its programs run on a commit, and if jr2 can run it again. */
  | { kind: "script"; pin: boolean; idempotent: boolean; timeoutMs: number; code?: string }
  /** A Query (ADR-0090): its calls by their names, each as the same Effect of a state is. `code`, also of a Script: the
   * id of its code in {@link MachineDoc.code}. */
  | { kind: "query"; calls: Array<{ name: string; effect: EffectDoc }>; timeoutMs: number; code?: string };

/** One state of the Machine; `states` nests in document order. */
export type MachineStateDoc = {
  /** Unique state id (custom `id:` respected). */
  id: string;
  /** Relative key — the segment that appears in a run's `status.value`. */
  key: string;
  type: "atomic" | "compound" | "parallel" | "final" | "history";
  /** Initial child state id (compound only). */
  initial?: string;
  /** Each invoke's id and slot; an Effect's carries its plain-data parts (ADR-0067) — what it runs,
   * where, and for how long, read without running anything. `fail`: the slot is a `fail()`, so this
   * state can fail the run (ADR-0073). `agent`: the slot is an Agent, and `src` its name. */
  invoke: Array<{ id: string; src: string; effect?: EffectDoc; fail?: true; agent?: true }>;
  tags: string[];
  description?: string;
  states: MachineStateDoc[];
  /** The child MACHINES this state runs — invoked ones (a subset of `invoke`, which stays the
   * complete invocation list) plus spawned ones (which appear nowhere else). See
   * {@link ChildMachineDoc}. A promise/callback actor has no state tree, so it is never here. */
  children: ChildMachineDoc[];
  /**
   * This state runs an `enqueueActions` closure, so THIS STATE'S `children` MAY BE INCOMPLETE.
   *
   * Spawning is an action, and `spawnChild` is the only static trace it leaves (see
   * {@link spawnedSrcs}). A spawn issued as `enqueue.spawnChild(...)` inside a closure resolves at
   * runtime — it can be conditional, looped, or have a computed `src` — so no amount of static
   * analysis recovers it, and the subgraph beneath it would simply be absent from the diagram while
   * the machine ran correctly. That silence is the hazard, not the omission: it once erased the
   * whole feature pipeline of a multi-stage Machine with no signal at all. So the doc carries the
   * fact it cannot see, and callers say so out loud (`opaqueStates`, surfaced on the page).
   */
  opaqueActions?: boolean;
};

/**
 * A child Machine reached from a state — the pipeline a workflow delegates to, which is most of
 * what it DOES. Attached to the state that runs it, so the renderer nests it where it belongs.
 *
 * `src` is the JOIN KEY: it is exactly the `src` a live child actor reports (`RunChild.src`), for
 * both kinds — a named actor keeps its name (`"body"`, `"worker"`, `"featureWorkspace"`), an inline
 * machine object gets xstate's generated key (`"xstate.invoke.0.wrapper.running"`) on both sides.
 * That is what lets the page hang a run's live child state under the right subgraph without the two
 * halves agreeing on anything but this string. Since ADR-0049 every kit wrapper names its child, so
 * the generated key is an author's shape only.
 */
export type ChildMachineDoc = {
  /** The join key — matches a live `RunChild.src` exactly. */
  src: string;
  /** Display name: the invoke id (`"body"`) or the spawned actor's name (`"featureWorkspace"`). */
  label: string;
  /** How the state reaches it: `invoke` binds it to the state's lifetime, `spawn` outlives it. */
  via: "invoke" | "spawn";
  /** The child's own structure. Absent iff `recursive`. */
  machine?: MachineBodyDoc;
  /** The machine is already an ancestor of this point — the body is up there, not repeated here. */
  recursive?: true;
};

/**
 * One event a Machine declares — its Vocabulary entry (ADR-0011), as the doc carries it. Same
 * shape a Gate's `accepts` serves, because it is the same thing seen statically: the name, what a
 * caller sends (JSON Schema), and who may send it.
 */
export type MachineEventDoc = {
  name: string;
  description?: string;
  /** Absent: each writing's state decides who may send it (ADR-0015) — see the body's `seats`. */
  audience?: EventAudience;
  /** The def's input schema as JSON Schema — what a form or a `jr2 send` prompt generates from. */
  input: unknown;
};

/** One Machine's structure, independent of what NAMES it (a `workflow` at the root, a `src` below). */
export type MachineBodyDoc = {
  /** Machine id. */
  id: string;
  root: MachineStateDoc;
  transitions: MachineTransitionDoc[];
  /** The events THIS Machine declares, and only this one (ADR-0049): a nested Machine's ride its
   * own `MachineBodyDoc`. Empty for a Machine not built by `jr2Setup`. */
  events: MachineEventDoc[];
  /** Who may send what, per state (ADR-0015): one entry per party on each state that invokes one —
   * the audience rule's answer for this Machine, as `jr2 up` prints it. Empty for a Machine not
   * built by `jr2Setup`. */
  seats: MachineSeat[];
  /** What the build found legal and suspect (ADR-0015) — a mode nothing enters, a pick a Gate above
   * takes from the Agent below, one name written for two parties on one path. */
  warnings: string[];
};

/** The serialized structure of a workflow's Machine. */
export type MachineDoc = MachineBodyDoc & {
  workflow: string;
  /** States whose child list may be incomplete — see {@link opaqueStates}. Computed once here, on
   * the server, so the notice reaches whoever renders the doc without every consumer re-walking it
   * to discover the diagram is lying. Absent on the nested `MachineBodyDoc`s: it is a whole-doc
   * question, and the root's walk already covers them. */
  opaqueStates?: string[];
  /** A run's doc only (`runMachine`, ADR-0070): each bound Chart the doc could not draw, so its Open
   * body shows the slot's own subgraph — the body's path in the run, its slot, and why (a stored
   * Chart the door no longer admits is drift, D-B). Absent when every bound Chart is drawn. */
  chartsNotDrawn?: Array<{ path: string; src: string; reason: string }>;
  /** The code of each Script and of each Query of the doc, by its id. Behind `read` (ADR-0014): {@link openDoc} leaves it
   * out. It is in the doc so that the Machine that an ended run keeps has it too (ADR-0069). */
  code?: Record<string, FunctionCode>;
};

/** The doc for the open band: the structure, and no code. */
export function openDoc({ code: _code, ...doc }: MachineDoc): MachineDoc {
  return doc;
}

/** Normalize a guard to a display name: setup() name, parameterized type, or `"inline"`. */
function guardName(guard: unknown): string | undefined {
  if (guard === undefined) return undefined;
  if (typeof guard === "string") return guard;
  // An inline arrow gets the property-inferred name "guard" — meaningless, so report "inline";
  // a deliberately named function (`guard: function isValid() {…}`) keeps its name.
  if (typeof guard === "function") return guard.name && guard.name !== "guard" ? guard.name : "inline";
  return (guard as { type?: string }).type ?? "inline";
}

/** Normalize an invoke `src` to a display name: setup() actor name or `"inline"`. */
function srcName(src: unknown): string {
  if (typeof src === "string") return src;
  return ((src as { id?: string })?.id ?? "inline") as string;
}

/**
 * The tail of a done/error descriptor's id. xstate names an ANONYMOUS invoke after its own position
 * (`0.body.working.claimTask`), so the raw descriptor spells out the whole path down to the state
 * the edge already leaves from. Only the last segment says anything new — and a label is not free:
 * in a layered graph an edge label's WIDTH becomes spacing between layers, so the path is paid for
 * in diagram width. The full descriptor stays on `event`, so nothing is lost.
 */
const shortId = (id = "") => id.slice(id.lastIndexOf(".") + 1);

/** Classify an event descriptor and derive its display label. */
function eventLabel(eventType: string): { kind: MachineTransitionDoc["kind"]; label: string } {
  if (eventType === "") return { kind: "always", label: "always" };
  const done = /^xstate\.done\.(?:actor|state)\.(.*)$/.exec(eventType);
  if (done) return { kind: "done", label: `done: ${shortId(done[1])}` };
  const error = /^xstate\.error\.actor\.(.*)$/.exec(eventType);
  if (error) return { kind: "error", label: `error: ${shortId(error[1])}` };
  const after = /^xstate\.after\.([^.]+)\./.exec(eventType);
  if (after) return { kind: "after", label: `after ${after[1]}` };
  return { kind: "event", label: eventType };
}

function serializeTransition(t: TransitionDefinition<any, any>): MachineTransitionDoc {
  const { kind, label } = eventLabel(t.eventType);
  const guard = guardName(t.guard);
  const doc: MachineTransitionDoc = {
    source: t.source.id,
    targets: (t.target ?? []).map((s) => s.id),
    event: t.eventType,
    label,
    kind,
  };
  if (guard !== undefined) doc.guard = guard;
  if (t.description !== undefined) doc.description = t.description;
  return doc;
}

/** The registry a `src` name resolves against, plus the cycle guard. One per machine level. */
type Scope = {
  /** The machine's `setup({ actors })` registry — where a named `src` is bound. */
  actors: Record<string, unknown>;
  /** The machines on the path from the root down to here. A machine already on it does not recurse. */
  path: Set<AnyStateMachine>;
  /** The code of the functions that the walk met, which the whole doc shares. */
  code: Map<string, FunctionCode>;
};

/** A machine actor, told apart from a promise/callback/observable one by having a state tree. */
function asMachine(logic: unknown): AnyStateMachine | undefined {
  return (logic as AnyStateMachine | undefined)?.root ? (logic as AnyStateMachine) : undefined;
}

/** The machine behind `node.invoke[index]`, if it is one. Named actors resolve through the registry;
 * an INLINE machine object survives only on the raw config node — xstate rewrites
 * `StateNode.invoke[].src` to a generated key (which is exactly the key the live child reports, so
 * the doc keeps it as the join `src` and looks the logic up here instead). */
function invokedMachine(node: StateNode<any, any>, index: number, scope: Scope): AnyStateMachine | undefined {
  const src = node.invoke[index]?.src;
  if (typeof src === "string") {
    const named = asMachine(scope.actors[src]);
    if (named) return named;
  }
  const config = [node.config.invoke ?? []].flat()[index] as { src?: unknown } | undefined;
  return asMachine(config?.src);
}

/** Walk every action list a state can carry: its entry, and all of its transitions'. */
function eachAction(node: StateNode<any, any>, visit: (action: { type?: unknown; src?: unknown }) => void): void {
  const scan = (actions: readonly unknown[] | undefined) => {
    for (const action of actions ?? []) visit(action as { type?: unknown; src?: unknown });
  };
  scan(node.entry);
  for (const defs of node.transitions.values()) for (const t of defs) scan(t.actions);
  for (const t of node.always ?? []) scan(t.actions);
}

/**
 * Does this state run an `enqueueActions` closure? If so its {@link MachineStateDoc.children} may be
 * incomplete — the closure is opaque, and a spawn inside it leaves no static trace at all.
 *
 * We cannot see through it (the body resolves at runtime against a live context and event), so the
 * honest move is to REPORT that we cannot, rather than emit a confidently wrong diagram. xstate
 * gives us exactly enough to do that: the action's `type` is `"xstate.enqueueActions"`, visible even
 * though its contents are not.
 */
function hasOpaqueActions(node: StateNode<any, any>): boolean {
  let opaque = false;
  eachAction(node, (a) => {
    if (a?.type === "xstate.enqueueActions") opaque = true;
  });
  return opaque;
}

/** Every actor name this state `spawnChild`s — from its entry actions or any of its transitions'.
 * A spawned child is an ACTION, so it appears nowhere in the state tree; this is its only trace.
 * Only a TOP-LEVEL `spawnChild` is visible; one issued inside an `enqueueActions` closure is not,
 * which is what {@link hasOpaqueActions} exists to flag. */
function spawnedSrcs(node: StateNode<any, any>): string[] {
  const srcs = new Set<string>();
  eachAction(node, (a) => {
    if (a?.type === "xstate.spawnChild" && typeof a.src === "string") srcs.add(a.src);
  });
  return [...srcs];
}

/** The child machines a state runs, invoked and spawned. */
function childMachines(node: StateNode<any, any>, scope: Scope): ChildMachineDoc[] {
  const docs: ChildMachineDoc[] = [];
  const attach = (src: string, label: string, via: ChildMachineDoc["via"], machine: AnyStateMachine) => {
    // Recursion is legal (a machine that spawns itself); serializing it is not. Name it and stop.
    if (scope.path.has(machine)) docs.push({ src, label, via, recursive: true });
    // A fresh path per branch, not a shared visited-set: two SIBLINGS may run the same machine, and
    // both should carry its body — only an ANCESTOR is a cycle.
    else docs.push({ src, label, via, machine: serializeBody(machine, new Set(scope.path), scope.code) });
  };

  node.invoke.forEach((inv, i) => {
    const machine = invokedMachine(node, i, scope);
    if (machine) attach(srcName(inv.src), inv.id, "invoke", machine);
  });
  for (const src of spawnedSrcs(node)) {
    const machine = asMachine(scope.actors[src]);
    if (machine) attach(src, src, "spawn", machine);
  }
  return docs;
}

function serializeState(node: StateNode<any, any>, into: MachineTransitionDoc[], scope: Scope): MachineStateDoc {
  // `node.always` entries are already in the transitions map under the eventless descriptor, so the
  // map alone is the complete edge set; a reference-set dedupe guards against either representation.
  const seen = new Set<TransitionDefinition<any, any>>();
  for (const defs of node.transitions.values()) {
    for (const t of defs) {
      if (!seen.has(t)) {
        seen.add(t);
        into.push(serializeTransition(t));
      }
    }
  }
  for (const t of node.always ?? []) {
    if (!seen.has(t)) {
      seen.add(t);
      into.push(serializeTransition(t));
    }
  }

  const children = Object.values(node.states as Record<string, StateNode<any, any>>).sort((a, b) => a.order - b.order);
  const doc: MachineStateDoc = {
    id: node.id,
    key: node.key,
    type: node.type,
    invoke: node.invoke.map((inv) => {
      const logic = typeof inv.src === "string" ? scope.actors[inv.src] : undefined;
      if (isFailSlot(logic)) return { id: inv.id, src: srcName(inv.src), fail: true as const };
      if (isAgent(logic)) return { id: inv.id, src: srcName(inv.src), agent: true as const };
      if (!isEffect(logic)) return { id: inv.id, src: srcName(inv.src) };
      const effect = effectDoc(logic.effect);
      const definition = functionOf(logic);
      if (definition !== undefined && (effect.kind === "script" || effect.kind === "query")) {
        const { id, code } = codeOf(definition);
        scope.code.set(id, code);
        effect.code = id;
      }
      return { id: inv.id, src: srcName(inv.src), effect };
    }),
    tags: [...node.tags],
    states: children.map((child) => serializeState(child, into, scope)),
    children: childMachines(node, scope),
  };
  if (node.type === "compound") doc.initial = node.initial.target[0]?.id;
  if (node.description !== undefined) doc.description = node.description;
  if (hasOpaqueActions(node)) doc.opaqueActions = true;
  return doc;
}

/** Every state whose `children` may be incomplete, by id — what a caller warns about. Walks the
 * whole doc, child machines included, since an opaque spawn hides just as well one level down. */
export function opaqueStates(doc: MachineDoc): string[] {
  const ids: string[] = [];
  const walk = (state: MachineStateDoc): void => {
    if (state.opaqueActions) ids.push(state.id);
    for (const child of state.children) if (child.machine) walk(child.machine.root);
    for (const nested of state.states) walk(nested);
  };
  walk(doc.root);
  return ids;
}

/** Every Machine body in a doc — the root's, then each child Machine's, depth-first in state order.
 * A recursive reference is not repeated: its body is already above it. */
export function machineBodies(doc: MachineBodyDoc): MachineBodyDoc[] {
  const out: MachineBodyDoc[] = [doc];
  const walk = (state: MachineStateDoc): void => {
    for (const child of state.children) if (child.machine) out.push(...machineBodies(child.machine));
    for (const nested of state.states) walk(nested);
  };
  walk(doc.root);
  return out;
}

/** Serialize one Machine — its own state tree and its own transitions. Each level carries its own
 * actor registry (a child machine resolves `src` names against ITS `setup`, not its parent's). */
function serializeBody(
  machine: AnyStateMachine,
  path: Set<AnyStateMachine>,
  code: Map<string, FunctionCode>,
): MachineBodyDoc {
  path.add(machine);
  const transitions: MachineTransitionDoc[] = [];
  const scope: Scope = { actors: machine.implementations.actors as Record<string, unknown>, path, code };
  const root = serializeState(machine.root, transitions, scope);
  const events = [...(vocabularyOf(machine)?.values() ?? [])].map((def) => ({
    name: def.name,
    ...(def.description !== undefined ? { description: def.description } : {}),
    ...(def.audience !== undefined ? { audience: def.audience } : {}),
    input: z.toJSONSchema(def.input),
  }));
  return { id: machine.id, root, transitions, events, seats: seatsOf(machine), warnings: loadWarningsOf(machine) };
}

/** Serialize a workflow's template Machine into the Console's DTO, child machines and all. */
export function serializeMachine(workflow: string, machine: AnyStateMachine): MachineDoc {
  const code = new Map<string, FunctionCode>();
  const doc: MachineDoc = { workflow, ...serializeBody(machine, new Set(), code) };
  return { ...doc, opaqueStates: opaqueStates(doc), ...(code.size ? { code: Object.fromEntries(code) } : {}) };
}

/** An Effect's plain data as the doc carries it: what it runs, read without running anything. */
function effectDoc(parts: EffectParts): EffectDoc {
  if (parts.kind === "http") {
    const { method, secrets, timeoutMs, idempotent } = parts;
    return {
      kind: "http",
      method,
      target: targetText(parts),
      secrets: [...secrets],
      timeoutMs,
      idempotent,
      ...(parts.file ? { file: true as const } : {}),
    };
  }
  if (parts.kind === "push") {
    const { sign, squash, force, pin, timeoutMs, slot } = parts;
    return { kind: "push", sign, squash, force, pin, timeoutMs, ...(slot ? { slot } : {}) };
  }
  if (parts.kind === "dispatch") {
    const { workflow, wait, timeoutMs, target } = parts;
    return {
      kind: "dispatch",
      workflow,
      wait,
      ...(target === undefined ? {} : { target: target === open ? "<open>" : target.url }),
      timeoutMs,
    };
  }
  if (parts.kind === "mcp") {
    const { op, server, tool, uri, prompt, timeoutMs, idempotent } = parts;
    return {
      kind: "mcp",
      op,
      server: server === open ? "<open>" : server,
      ...(tool !== undefined ? { tool: tool === open ? "<open>" : tool } : {}),
      ...(uri !== undefined ? { uri } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      idempotent,
    };
  }
  if (parts.kind === "script") {
    const { pin, idempotent, timeoutMs } = parts;
    return { kind: "script", pin, idempotent, timeoutMs };
  }
  if (parts.kind === "query") {
    const calls = Object.entries(parts.uses).map(([name, used]) => ({ name, effect: effectDoc(used) }));
    return { kind: "query", calls, timeoutMs: parts.timeoutMs };
  }
  const { argv, timeoutMs, secrets, pin } = parts;
  return {
    kind: "command",
    argv: argvText(argv),
    timeoutMs,
    ...(secrets?.length ? { secrets: [...secrets] } : {}),
    ...(pin ? { pin } : {}),
  };
}
