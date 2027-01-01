// A Query as the read of a Gate's look, and then as the read of a Source, for the test of the whole way of each one
// (test/function/query-and-effector.test.ts). The test puts the address of its server in place of SERVER.

import type {} from "@jr2/orchestrator/hooks/gitlab";
import {
  bearer,
  defineEvent,
  gate,
  http,
  jr2Setup,
  pool,
  query,
  relook,
  returnedOf,
  secret,
  source,
} from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";

const SERVER = "http://127.0.0.1:1";
const read = { method: "GET", auth: bearer(secret("jira")), idempotent: true } as const;
const uses = {
  reviews: http({ ...read, url: `${SERVER}/reviews`, output: z.array(z.string()) }),
  checks: http({ ...read, url: `${SERVER}/checks`, output: z.object({ green: z.boolean() }) }),
};
/** Two calls in one read: the reviews of the change, and its checks. */
const verdict = query(
  async (calls) => {
    const [reviews, checks] = await Promise.all([calls.reviews(), calls.checks()]);
    return { ready: checks.value.green && reviews.value.includes("approved") };
  },
  { output: z.object({ ready: z.boolean() }), uses },
);
const items = query(async (calls) => (await calls.issues()).value.map((n) => ({ n })), {
  output: z.array(z.object({ n: z.number() })),
  uses: { issues: http({ ...read, url: `${SERVER}/issues`, output: z.array(z.number()) }) },
});

const ready = defineEvent({ name: "ready", input: z.object({}) });
const worker = jr2Setup({ types: {} as { context: { n: number }; input: { n: number } } }).createMachine({
  id: "worker",
  context: ({ input }) => ({ n: input.n }),
  initial: "done",
  states: { done: { type: "final" } },
  output: ({ context }) => context.n * 10,
});

export const machine = jr2Setup({
  types: {} as { context: { items?: unknown } },
  events: [ready],
  actors: {
    review: gate({
      delivers: [ready],
      hooks: { gitlab: { "merge_request.approved": () => relook() } },
      look: {
        read: verdict,
        input: () => undefined,
        every: "1h",
        until: (out) => (returnedOf(out)?.ready ? { type: "ready" } : undefined),
      },
    }),
    issues: pool(worker, { id: "issues", source: source({ read: items }), itemId: (item) => `n-${item.n}` }),
  },
}).createMachine({
  id: "looks",
  context: {},
  initial: "reviewing",
  states: {
    reviewing: { invoke: { src: "review", id: "review" }, on: { ready: "draining" } },
    draining: {
      invoke: {
        src: "issues",
        id: "issues",
        onDone: { target: "done", actions: assign({ items: ({ event }) => event.output.items }) },
      },
    },
    done: {},
  },
});
