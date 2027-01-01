// The kind tier's Gate whose look reads with a Query (ADR-0011, ADR-0090), with no Workspace. The Query reads the word of
// the run from the echo server, and the Gate opens when that word is `approved`. `every` is one hour, so each read of a
// scenario after the first one comes from the Hook: a review on GitHub with the run's marker gives `relook()`.
//
// The function writes the name of its pod to the run's feed, so a step sees where each read ran.

import { hostname } from "node:os";
import type {} from "@jr2/orchestrator/hooks/github";
import { defineEvent, gate, jr2Setup, query, relook, returnedOf, type HostInjectedInput } from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";
import { fact, marker } from "../lib/facts.ts";

const door = z.object({ marker });
type Context = HostInjectedInput & z.infer<typeof door> & { by?: string };

const approve = defineEvent({ name: "approve", input: z.object({ by: z.string() }) });

const review = gate({
  meta: door,
  delivers: [approve],
  hooks: {
    github: {
      "pull_request_review.submitted": ({ payload, meta }) =>
        payload.review.body === meta.marker ? relook() : undefined,
    },
  },
  look: {
    read: query(
      async (calls, { marker }) => {
        const { value } = await calls.fact({ marker });
        console.log(`read ${value.fact} in ${hostname()}`);
        // `odd` is no marker, so jr2 refuses this call before the Effector gets it.
        if (value.fact === "odd") await calls.fact({ marker: value.fact });
        return value.fact;
      },
      { input: door, output: z.string(), uses: { fact }, timeout: "2m" },
    ),
    input: (meta) => meta,
    every: "1h",
    until: (output) => (returnedOf(output) === "approved" ? { type: "approve", by: "the look" } : undefined),
  },
});

export const machine = jr2Setup({
  types: {} as { context: Context; input: HostInjectedInput & z.infer<typeof door> },
  events: [approve],
  actors: { review },
}).createMachine({
  id: "looked",
  input: door,
  context: ({ input }) => input,
  initial: "waiting",
  states: {
    waiting: {
      invoke: { src: "review", input: ({ context }) => ({ meta: { marker: context.marker } }) },
      on: { approve: { target: "approved", actions: assign({ by: ({ event }) => event.by }) } },
    },
    approved: { type: "final" },
  },
  output: ({ context }) => ({ by: context.by ?? "" }),
});
