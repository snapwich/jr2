// The one workflow of this Instance: a Menu-only Agent and no `workspace()` (ADR-0031).

import { z } from "zod";
import { agent, defineEvent, fail, jr2Setup } from "@jr2/orchestrator";

const advise = defineEvent({ name: "advise", input: z.object({ summary: z.string() }) });

export const machine = jr2Setup({
  events: [advise],
  actors: {
    advisor: agent({
      model: "fake/model-x",
      workspace: "none",
      instructions: "You advise a small team. End your turn with one of the tools that your Menu offers.",
    }),
    fail: fail(),
  },
}).createMachine({
  id: "advised",
  on: { "agent.fault": { target: ".faulted" } },
  initial: "advising",
  states: {
    advising: {
      invoke: { src: "advisor", input: { prompt: "what should the team do next?" } },
      on: { advise: { target: "advised" } },
    },
    advised: { type: "final" },
    faulted: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
  },
});
