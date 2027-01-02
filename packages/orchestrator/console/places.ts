// Where the conversations of a run happened on its Machine (ADR-0032). Each state that invokes an
// Agent is a PLACE. A conversation row of `GET /runs/:id/conversations` has the actor path of each
// invoke whose Turn used it (`paths`), and a path names a place: its segments are the ids of the
// child Machines' actors, and its last segment is the invoke's id. Pure, with no DOM, so the test
// suite reads it as it reads store.ts.
//
// A live child Machine has one box for each instance, so its segment is that instance's id. A child
// Machine with no live instance has one box for all of them (canvas.ts's "template"): an INVOKED one
// has the id of its invoke, and a SPAWNED one takes each id, so an ended fan-out gathers there.

import type { ConversationRow } from "./conversation.ts";
import type { ChildMachineDoc, MachineBodyDoc, MachineStateDoc, RunChild } from "./machine.ts";

/** One segment of a place's actor path: an id, or `null` for each id (the template of a spawned
 *  child Machine). */
type Segment = string | null;

/** One state that invokes an Agent, in one box of the diagram. */
export type Place = {
  /** The place's own key: one state can invoke two Agents. */
  key: string;
  /** The diagram's node of the state (canvas.ts's scope and the state id). */
  nodeId: string;
  /** The state's key, as the diagram's box names it. */
  state: string;
  agent: string;
  /** The Agent's slot. Of a template of a spawned child Machine, a name for the tab only: no run
   *  has such a slot. */
  slot: string;
  path: Segment[];
  invoke: string;
};

/** One segment of an Agent's slot: the same encoding as `slotSegment` in registration.ts. */
function slotSegment(id: string): string {
  if (id === "") return "~";
  if (id === "root") return "~72oot";
  let out = "";
  for (const ch of id) {
    if (/^[A-Za-z0-9_-]$/.test(ch)) out += ch;
    else {
      for (const byte of new TextEncoder().encode(ch)) out += `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/** Each place of `doc`, in the order of the diagram's states, for the instances that are live. */
export function placesOf(doc: MachineBodyDoc | null, live: readonly RunChild[]): Place[] {
  const places: Place[] = [];
  const body = (b: MachineBodyDoc, scope: string, path: Segment[], children: readonly RunChild[]): void => {
    const state = (s: MachineStateDoc): void => {
      for (const inv of s.invoke) {
        if (!inv.agent) continue;
        const machine = path.map((p) => (p === null ? "*" : slotSegment(p))).join(".") || "root";
        const nodeId = scope + s.id;
        places.push({
          key: `${nodeId}#${inv.id}`,
          nodeId,
          state: s.key,
          agent: inv.src,
          slot: `${machine}/${inv.src}`,
          path,
          invoke: inv.id,
        });
      }
      s.states.forEach(state);
      for (const cm of s.children) child(cm);
    };
    const child = (cm: ChildMachineDoc): void => {
      if (!cm.machine) return;
      const instances = children.filter((c) => c.src === cm.src);
      for (const inst of instances) body(cm.machine, `${scope}${inst.id}/`, [...path, inst.id], inst.children);
      if (!instances.length)
        body(cm.machine, `${scope}~${cm.src}/`, [...path, cm.via === "spawn" ? null : cm.label], []);
    };
    state(b.root);
  };
  if (doc) body(doc, "", [], live);
  return places;
}

/** Whether `path`, one invoke's actor path, is at `place`. */
function at(place: Place, path: readonly string[]): boolean {
  if (path.length !== place.path.length + 1 || path[path.length - 1] !== place.invoke) return false;
  return place.path.every((segment, i) => segment === null || segment === path[i]);
}

/** Whether `slot` is a slot of `place`'s Agent: what a row with no `paths` has (a run that an older
 *  Orchestrator recorded). */
function slotAt(place: Place, slot: string): boolean {
  const cut = slot.lastIndexOf("/");
  if (slot.slice(cut + 1) !== place.agent) return false;
  const machine = slot.slice(0, cut);
  const segments = machine === "root" ? [] : machine.split(".");
  return (
    segments.length === place.path.length &&
    place.path.every((segment, i) => segment === null || slotSegment(segment) === segments[i])
  );
}

/** The places of one conversation: more than one when it continued in another state. */
export function placesOfRow(places: readonly Place[], row: ConversationRow): Place[] {
  if (row.paths?.length) return places.filter((p) => row.paths!.some((path) => at(p, path)));
  return row.slot === undefined ? [] : places.filter((p) => slotAt(p, row.slot!));
}

/** What the diagram says of one place: its conversations, the first first. */
export type PlaceTalk = { place: Place; rows: ConversationRow[] };

/** The conversations of each place, by the place's key. */
export function talkOfPlaces(places: readonly Place[], rows: readonly ConversationRow[]): Map<string, PlaceTalk> {
  const out = new Map<string, PlaceTalk>(places.map((place) => [place.key, { place, rows: [] }]));
  for (const row of rows) for (const place of placesOfRow(places, row)) out.get(place.key)!.rows.push(row);
  return out;
}
