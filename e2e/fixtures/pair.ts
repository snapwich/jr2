// An e2e fixture for a run's Usage (ADR-0087): two Agents on two models, one Turn each, so the
// record has a row for each Agent and model. The coder works first and hands to the reviewer; the
// reviewer's `approve` ends the run. Each Turn says `continue`, so the surfaces sit at the
// structural ids `<runId>/root/coder` and `<runId>/root/reviewer` (ADR-0057).
//
// The tier's stub Harness never runs a model: what it settles at each sweep is what the scenario
// scripts (`scriptStub`).
//
// Filename `pair.ts` → workflow "pair".

import { z } from "zod";
import {
  agent,
  defineEvent,
  fail,
  jr2Setup,
  type AgentTurnInput,
  type AgentTurnPlacement,
} from "@jr2/orchestrator/internal";

const requestReview = defineEvent({
  name: "request_review",
  description: "Hand the work off for review.",
  input: z.object({ summary: z.string() }),
});
const approve = defineEvent({ name: "approve", description: "Approve the work.", input: z.object({}) });

type Input = { endpoint: string };
type Ctx = { endpoint: string };

const coder = agent({
  model: "stub/model",
  instructions: "You are the coder. Do the work, then end your turn by calling one of your tools.",
});

const reviewer = agent({
  model: "stub/large",
  instructions: "You are the reviewer. Read the work, then end your turn by calling one of your tools.",
});

export const machine = jr2Setup({
  types: {} as { context: Ctx; input: Input },
  events: [requestReview, approve],
  actors: { coder, reviewer, fail: fail() },
}).createMachine({
  id: "pair",
  context: ({ input }) => ({ endpoint: input.endpoint }),
  on: { "agent.fault": { target: ".faulted" } },
  initial: "working",
  states: {
    working: {
      invoke: {
        src: "coder",
        input: ({ context }): AgentTurnInput & AgentTurnPlacement => ({
          endpoint: context.endpoint,
          prompt: "Do the work, then call request_review.",
          continue: true,
        }),
      },
      on: { request_review: "reviewing" },
    },
    reviewing: {
      invoke: {
        src: "reviewer",
        input: ({ context }): AgentTurnInput & AgentTurnPlacement => ({
          endpoint: context.endpoint,
          prompt: "Review the work, then call approve.",
          continue: true,
        }),
      },
      on: { approve: "done" },
    },
    done: { type: "final" },
    faulted: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
  },
});
