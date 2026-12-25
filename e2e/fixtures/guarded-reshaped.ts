// `guarded.ts` after an edit that changes its SHAPE (ADR-0030): the state a parked run is sitting
// in is renamed `working` → `implementing`. Same workflow name, same vocabulary. Installed OVER
// "guarded" by the "strands nothing" scenarios of e2e/features/assembly.feature, it is the SECOND
// Assembly: a run parked in `working` under the first resumes under the first, and a new run
// starts here, at `implementing` (ADR-0069).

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
  description: "Hand the work off for review. Needs a non-empty summary.",
  input: z.object({ summary: z.string() }),
});
const escalate = defineEvent({
  name: "escalate",
  description: "Give up and hand to a human. Only legal after an attempt.",
  input: z.object({ reason: z.string() }),
});

type Input = { endpoint: string; attempts?: number };
type Ctx = { endpoint: string; attempts: number };

/** The Agent this Machine carries (ADR-0049): a slot, so the name the Turn is admitted under is
 * the slot key. The definition's CONTENT is inert here — the tier's stub Harness never runs a
 * model — but a slot IS its definition, so it is stated. */
const coder = agent({
  model: "stub/model",
  instructions: "You are the coder. Do the work, then end your turn by calling one of your tools.",
});

export const machine = jr2Setup({
  types: {} as { context: Ctx; input: Input },
  events: [requestReview, escalate],
  actors: { coder, fail: fail() },
}).createMachine({
  id: "guarded",
  context: ({ input }) => ({
    endpoint: input.endpoint,
    attempts: input.attempts ?? 0,
  }),
  on: { "agent.fault": { target: ".faulted" } },
  initial: "implementing",
  states: {
    implementing: {
      invoke: {
        src: "coder",
        // Same Turn as `guarded`'s — the Frame, `continue`, and the stub tier's mechanism seat
        // (ADR-0057). Only the STATE KEY differs, which is the whole point of this fixture.
        input: ({ context }): AgentTurnInput & AgentTurnPlacement => ({
          endpoint: context.endpoint,
          prompt: "Do the work, then call request_review with a summary.",
          continue: true,
        }),
      },
      on: {
        request_review: { guard: ({ event }) => event.summary.trim().length > 0, target: "done" },
        escalate: { guard: ({ context }) => context.attempts > 0, target: "done" },
      },
    },
    done: { type: "final" },
    faulted: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
  },
});
