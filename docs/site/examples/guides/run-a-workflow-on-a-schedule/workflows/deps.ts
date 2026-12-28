import { assign } from "xstate";
import { z } from "zod";
import { defineEvent, jr2Setup } from "@jr2/orchestrator";

// The answer of the person who checks the dependencies.
const checked = defineEvent({
  name: "checked",
  description: "I checked the dependencies. Say what you changed.",
  input: z.object({ note: z.string().min(1) }),
});

type Context = { dueAt: string; note?: string };

// One run for each tick. The run waits until a person checks the dependencies.
export const machine = jr2Setup({
  types: {} as { input: { dueAt: string }; context: Context },
  events: [checked],
}).createMachine({
  id: "deps",
  // The door: the deps-weekly Pool sends the due time of the tick.
  input: z.object({ dueAt: z.string() }),
  context: ({ input }) => ({ dueAt: input.dueAt }),
  initial: "waiting",
  states: {
    waiting: {
      invoke: { src: "gate", input: ({ context }) => ({ meta: { dueAt: context.dueAt } }) },
      on: { checked: { target: "done", actions: assign({ note: ({ event }) => event.note }) } },
    },
    done: { type: "final" },
  },
});
