import { assign } from "xstate";
import { z } from "zod";
import { bearer, fail, faultOf, http, jr2Setup, passed, query, retry, returnedOf, secret } from "@jr2/orchestrator";

const door = z.object({ days: z.number().int().positive().describe("The days with no change.") });
type Input = z.infer<typeof door>;
type Context = Input & { stale: string[]; reason?: string };

// #region query
const page = http({
  method: "GET",
  url: "https://tracker.example.com/api/issues",
  auth: bearer(secret("tracker-token")),
  // jr2 can make each call of a Query again, so each GET has this mark.
  idempotent: true,
  input: z.object({ page: z.number().int() }),
  request: ({ page }) => ({ query: { state: "open", page: String(page) } }),
  output: z.object({
    issues: z.array(z.object({ key: z.string(), updated: z.string() })),
    next: z.number().int().nullable(),
  }),
});

const staleIssues = query(
  async (calls, { days }) => {
    const oldest = Date.now() - days * 24 * 60 * 60 * 1000;
    const stale: string[] = [];
    for (let next: number | null = 1; next !== null; ) {
      const input: { page: number } = { page: next };
      // A 429 or a 503 can pass: `retry` waits, and calls again. The call throws for each other failure.
      const { value } = await retry(() => calls.page(input));
      stale.push(...value.issues.filter((issue) => Date.parse(issue.updated) < oldest).map((issue) => issue.key));
      next = value.next;
    }
    return stale;
  },
  { input: z.object({ days: z.number() }), output: z.array(z.string()), uses: { page } },
);
// #endregion query

export const machine = jr2Setup({
  types: {} as { context: Context; input: Input; output: { stale: string[] } },
  actors: {
    staleIssues,
    // The post is a write, so it is a state, and not a call of the Query.
    post: http({
      method: "POST",
      url: "https://chat.example.com/api/messages",
      auth: bearer(secret("chat-token")),
      input: z.object({ text: z.string() }),
      request: ({ text }) => ({ json: { text } }),
    }),
    fail: fail(),
  },
}).createMachine({
  id: "stale-issues",
  input: door,
  context: ({ input }) => ({ ...input, stale: [] }),
  initial: "reading",
  states: {
    // #region state
    reading: {
      invoke: {
        src: "staleIssues",
        input: ({ context }) => ({ days: context.days }),
        onDone: [
          { guard: ({ event }) => returnedOf(event.output)?.length === 0, target: "done" },
          {
            guard: ({ event }) => passed(event.output),
            target: "posting",
            actions: assign({ stale: ({ event }) => returnedOf(event.output) ?? [] }),
          },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    // #endregion state
    posting: {
      invoke: {
        src: "post",
        input: ({ context }) => ({ text: `No change in ${context.days} days: ${context.stale.join(", ")}` }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "done" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    done: { type: "final" },
    // Not a final state: the run ends `failed`, with the reason.
    failed: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: context.reason ?? "a call did not succeed" }) },
    },
  },
  output: ({ context }) => ({ stale: context.stale }),
});
