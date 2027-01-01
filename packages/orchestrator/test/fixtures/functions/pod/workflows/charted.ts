// A Machine that lends a Query to a Chart (ADR-0070, ADR-0090), for test/function/query-and-effector.test.ts. The test puts the
// address of its server in place of SERVER, so the Orchestrator and the pod read one file.

import { bearer, chartSchema, http, jr2Setup, openBody, query, secret, type OpenBodyOutput } from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";

const SERVER = "http://127.0.0.1:1";
const Page = z.object({ ids: z.array(z.number()), next: z.number().nullable() });
const page = http({
  method: "GET",
  url: `${SERVER}/pages`,
  auth: bearer(secret("jira")),
  idempotent: true,
  input: z.object({ page: z.number() }),
  request: ({ page }) => ({ query: { page: String(page) } }),
  output: Page,
});

const input = z.object({ from: z.number(), most: z.number().default(2) });
const output = z.array(z.number());

/** The ids of at most `most` pages, from the page `from`. */
const ids = query(
  async (calls, { from, most }) => {
    const found: number[] = [];
    for (let at: number | null = from, n = 0; at !== null && n < most; n++) {
      const { value }: { value: z.infer<typeof Page> } = await calls.page({ page: at });
      found.push(...value.ids);
      at = value.next;
    }
    return found;
  },
  { input, output, uses: { page } },
);

type Input = { chart: string; topic: string };
type Context = Input & { result?: OpenBodyOutput };

export const machine = jr2Setup({
  types: {} as { context: Context; input: Input },
  actors: {
    ids,
    // The body does not lend it.
    hidden: query(async () => [0], { output, uses: { page } }),
    body: openBody({
      lends: { effects: ["ids"] },
      allows: { models: [], workspace: [] },
      ceilings: { turns: 1, wallClock: "5m", transitions: 12, fanOut: 2, size: 65536 },
    }),
  },
}).createMachine({
  id: "charted",
  input: z.object({ chart: chartSchema, topic: z.string() }),
  context: ({ input }) => ({ ...input }),
  initial: "running",
  states: {
    running: {
      invoke: {
        src: "body",
        input: ({ context }: { context: Context }) => ({ chart: context.chart, topic: context.topic }),
        onDone: { target: "done", actions: assign({ result: ({ event }) => event.output as OpenBodyOutput }) },
      },
    },
    // It invokes the Query itself too, by the same key.
    unused: { invoke: { src: "ids", input: { from: 1 } } },
    done: {},
  },
});
