// A Machine that lends a Gate slot and a Pool to a Chart (ADR-0070), and each of them reads with a Query (ADR-0011, ADR-0017),
// for test/function/query-and-effector.test.ts. The test puts the address of its server in place of SERVER, so the Orchestrator
// and the pod read one file.

import type {} from "@jr2/orchestrator/hooks/gitlab";
import {
  bearer,
  chartSchema,
  defineEvent,
  gate,
  http,
  jr2Setup,
  openBody,
  pool,
  query,
  relook,
  returnedOf,
  secret,
  source,
  type OpenBodyOutput,
} from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";

const SERVER = "http://127.0.0.1:1";
const read = { method: "GET", auth: bearer(secret("jira")), idempotent: true } as const;

const ready = defineEvent({ name: "ready", input: z.object({ by: z.string() }) });
const review = gate({
  // All that a Chart gives to the Gate: the read of the look gets it through `input`.
  meta: z.object({ label: z.string() }),
  delivers: [ready],
  hooks: { gitlab: { "merge_request.approved": () => relook() } },
  look: {
    read: query(async (calls, { label }) => (await calls.reviews()).value.includes(label), {
      input: z.object({ label: z.string().max(20) }),
      output: z.boolean(),
      uses: { reviews: http({ ...read, url: `${SERVER}/reviews`, output: z.array(z.string()) }) },
    }),
    input: ({ label }) => ({ label }),
    every: "1h",
    until: (out) => (returnedOf(out) ? { type: "ready", by: "the look" } : undefined),
  },
});

const worker = jr2Setup({ types: {} as { context: { n: number }; input: { n: number } } }).createMachine({
  id: "worker",
  context: ({ input }) => ({ n: input.n }),
  initial: "done",
  states: { done: { type: "final" } },
  output: ({ context }) => context.n * 10,
});
const issues = pool(worker, {
  id: "issues",
  source: source({
    read: query(async (calls) => (await calls.issues()).value.map((n) => ({ n })), {
      output: z.array(z.object({ n: z.number() })),
      uses: { issues: http({ ...read, url: `${SERVER}/issues`, output: z.array(z.number()) }) },
    }),
  }),
  itemId: (item) => `n-${item.n}`,
});

type Context = { chart: string; result?: OpenBodyOutput };

export const machine = jr2Setup({
  types: {} as { context: Context; input: { chart: string } },
  events: [ready],
  actors: {
    review,
    issues,
    body: openBody({
      lends: { gates: ["review"], machines: ["issues"] },
      allows: { models: [], workspace: [] },
      ceilings: { turns: 1, wallClock: "5m", transitions: 12, fanOut: 4, size: 65536 },
    }),
  },
}).createMachine({
  id: "charted-reads",
  input: z.object({ chart: chartSchema }),
  context: ({ input }) => ({ ...input }),
  initial: "running",
  states: {
    running: {
      invoke: {
        src: "body",
        input: ({ context }: { context: Context }) => ({ chart: context.chart }),
        onDone: { target: "done", actions: assign({ result: ({ event }) => event.output as OpenBodyOutput }) },
      },
    },
    // `jr2Setup` wants a state that handles the event of the slot, also of one that the Machine only lends.
    unused: { invoke: { src: "review", input: { meta: { label: "" } } }, on: { ready: "done" } },
    done: {},
  },
});
