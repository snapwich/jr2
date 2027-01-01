// A Query (ADR-0090) with a call that reads and one that its author says only reads. An Orchestrator with no cluster has no
// pod for it, and the state hears that.

import { http, jr2Setup, query, secret, text } from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";

const authorization = text`Bearer ${secret("NOTES_TOKEN")}`;

const count = query(
  async (calls) => {
    const { body } = await calls.page({ page: 1 });
    await calls.search({ text: "open" });
    return { size: String(body).length };
  },
  {
    output: z.object({ size: z.number() }),
    uses: {
      page: http({
        method: "GET",
        url: "https://notes.test/pages",
        headers: { authorization },
        input: z.object({ page: z.number() }),
        request: ({ page }) => ({ query: { page: String(page) } }),
        idempotent: true,
      }),
      search: http({
        method: "POST",
        url: "https://search.test/find",
        input: z.object({ text: z.string() }),
        request: (json) => ({ json }),
        reads: true,
      }),
    },
  },
);

export const machine = jr2Setup({
  types: {} as { context: { said: string }; input: object; output: { said: string } },
  actors: { count },
}).createMachine({
  id: "counted",
  context: { said: "" },
  initial: "counting",
  output: ({ context }) => ({ said: context.said }),
  states: {
    counting: {
      invoke: {
        src: "count",
        onDone: { target: "ended", actions: assign({ said: ({ event }) => event.output.outcome }) },
        onError: { target: "ended", actions: assign({ said: ({ event }) => (event.error as Error).message }) },
      },
    },
    ended: { type: "final" },
  },
});
