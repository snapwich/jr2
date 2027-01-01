// A Query in a state, for the test of the whole way of a call (test/function/query-and-effector.test.ts). The test puts the
// address of its server in place of SERVER, so the Orchestrator and the pod read one file.

import {
  bearer,
  CallError,
  defineEvent,
  gate,
  http,
  jr2Setup,
  mcp,
  query,
  retry,
  secret,
  type Calls,
} from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";

const SERVER = "http://127.0.0.1:1";
const Page = z.object({ ids: z.array(z.number()), next: z.number().nullable() });
const read = { method: "GET", auth: bearer(secret("jira")), idempotent: true } as const;
const at = (path: string) => ({ ...read, url: `${SERVER}/${path}` });
const uses = {
  page: http({
    ...at("pages"),
    input: z.object({ page: z.number() }),
    request: ({ page }) => ({ query: { page: String(page) } }),
    output: Page,
  }),
  branch: http({ ...at("branch"), output: z.object({ sha: z.string() }) }),
  busy: http(at("busy")),
  wrong: http({ ...at("wrong"), output: Page }),
  large: http(at("large")),
  whole: http({ ...at("large"), maxBody: 16 << 20 }),
  held: http(at("held")),
  search: mcp.call("tracker", "search", { input: z.object({ text: z.string() }), reads: true }),
};

const functions: Record<string, (calls: Calls<typeof uses>) => Promise<any>> = {
  async pages(calls) {
    const ids: number[] = [];
    for (let next: number | null = 1; next !== null; ) {
      const { value }: { value: z.infer<typeof Page> } = await calls.page({ page: next });
      ids.push(...value.ids);
      next = value.next;
    }
    return ids;
  },
  async absent(calls) {
    const answer = await calls.branch(undefined, { nothrow: [404] });
    return "value" in answer ? answer.value : { status: answer.status, body: answer.body };
  },
  busy: async (calls) => (await retry(() => calls.busy(), { tries: 3 })).body,
  wrong: async (calls) => (await calls.wrong()).value,
  async large(calls) {
    const cut = await calls.large().catch((error: unknown) => (error instanceof CallError ? error.reason : "no"));
    return { cut, whole: (await calls.whole()).body.length };
  },
  held: async (calls) => (await calls.held()).body,
  // No page has this number, so the definition's input schema refuses it, and jr2 sends nothing.
  refused: async (calls) => (await calls.page({ page: "one" as never })).value,
  search: async (calls) => (await calls.search({ text: "a word" })).text,
};

const leave = defineEvent({ name: "leave", input: z.object({}) });
type Context = { what: string; output?: unknown };

export const machine = jr2Setup({
  types: {} as { context: Context; input: { what: string } },
  events: [leave],
  actors: {
    reading: query((calls, { what }) => functions[what]!(calls), {
      input: z.object({ what: z.string() }),
      output: z.any(),
      uses,
    }),
    leaving: gate({ delivers: [leave], look: "none" }),
  },
}).createMachine({
  id: "reads",
  context: ({ input }) => ({ what: input.what }),
  initial: "reading",
  states: {
    reading: {
      invoke: [
        {
          src: "reading",
          input: ({ context }) => ({ what: context.what }),
          onDone: { target: "done", actions: assign({ output: ({ event }) => event.output }) },
        },
        { src: "leaving", id: "leaving" },
      ],
      on: { leave: "left" },
    },
    done: {},
    left: {},
  },
});
