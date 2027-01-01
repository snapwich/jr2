// A workflow file with a Script and a Query in each place of a Machine that can hold one (ADR-0090). The test imports it
// two times, as the Orchestrator and the pod of a function do. Each function gives its own name, so that a test can tell
// one from another.

import { z } from "zod";
import { createMachine, type AnyStateMachine } from "xstate";
import {
  command,
  customize,
  defineEvent,
  gate,
  http,
  jr2Setup,
  open,
  openBody,
  pool,
  query,
  returnedOf,
  script,
  source,
  workspace,
} from "../../../../src/index.ts";

const Name = z.object({ name: z.string() });
const uses = { runs: http({ method: "GET", url: "https://example.com", idempotent: true }) };
const queryNamed = (name: string) => query(async () => ({ name }), { output: Name, uses });
const scriptNamed = (name: string) => script(async () => ({ name }), { output: Name });

const go = defineEvent({ name: "go", input: z.object({}) });
const verify = scriptNamed("verify");

/** A child Machine that is at two slots. */
const nested = jr2Setup({ actors: { deep: queryNamed("deep") } }).createMachine({ id: "nested" });

const body = jr2Setup({
  events: [go],
  actors: {
    verify,
    // The same definition a second time: each slot has an address, and both lead to one function.
    again: verify,
    pinned: script(async () => ({ name: "pinned" }), { output: Name, pin: true }),
    ci: gate({
      delivers: [go],
      look: { read: queryNamed("look"), input: () => undefined, until: () => undefined },
    }),
    tests: command(["npm", "test"]),
    status: queryNamed("status"),
    ownOnly: queryNamed("ownOnly"),
    one: nested,
    two: nested,
    // A slot of the author with the name of an actor of a Pool is no part of a Pool.
    read: queryNamed("read"),
    chart: openBody({
      lends: { effects: ["status", "tests"], machines: ["one"], gates: ["ci"] },
      allows: { models: [], workspace: [] },
      ceilings: { turns: 1, wallClock: "1m", transitions: 10, fanOut: 1, size: 1000 },
    }),
  },
}).createMachine({
  id: "body",
  on: { "workspace.lost": ".done" },
  initial: "waiting",
  states: { waiting: { invoke: { src: "ci" }, on: { go: "done" } }, done: { type: "final" } },
});

const worker = customize(workspace(body, { repos: { app: open } }), {
  repos: { app: "https://github.com/you/app.git" },
});

export const machine: AnyStateMachine = pool(worker, {
  id: "triage",
  source: source({ read: queryNamed("source"), items: (out) => (returnedOf(out) ? [{ id: "a" }] : []) }),
  itemId: (item) => item.id,
});

/** A Machine that composes itself, as a recursive worker does: the walk stops. */
export const recursive: AnyStateMachine = (() => {
  const actors: Record<string, unknown> = { own: queryNamed("own") };
  const self = createMachine({ id: "recursive" }).provide({ actors } as never);
  (self.implementations.actors as Record<string, unknown>).self = self;
  return self;
})();
