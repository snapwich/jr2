import { assign } from "xstate";
import { z } from "zod";
import { bearer, fail, faultOf, http, jr2Setup, passed, returnedOf, secret } from "@jr2/orchestrator";

const door = z.object({ issue: z.string().describe("The number of the issue.") });
type Input = z.infer<typeof door>;
type Context = Input & { title?: string; duplicates?: number[]; reason?: string };

export const machine = jr2Setup({
  types: {} as { context: Context; input: Input; output: { duplicates: number[] } },
  actors: {
    // #region query
    // `issue` is one path segment, and each entry of `query` is one parameter. jr2 encodes each of them.
    issue: http({
      method: "GET",
      url: "https://tracker.example.com/api/issues",
      auth: bearer(secret("tracker-token")),
      idempotent: true,
      input: z.object({ issue: z.string() }),
      request: ({ issue }) => ({ path: [issue], query: { fields: "title" } }),
      output: z.object({ title: z.string() }),
    }),
    // #endregion query
    // #region reads
    // A search is a POST that changes nothing, so its definition says `reads: true`.
    search: http({
      method: "POST",
      url: "https://tracker.example.com/api/search",
      auth: bearer(secret("tracker-token")),
      reads: true,
      input: z.object({ title: z.string() }),
      request: ({ title }) => ({ json: { text: title, state: "open" } }),
      output: z.object({ issues: z.array(z.object({ number: z.number() })) }),
    }),
    // #endregion reads
    fail: fail(),
  },
}).createMachine({
  id: "find-a-duplicate",
  input: door,
  context: ({ input }) => input,
  initial: "reading",
  states: {
    reading: {
      invoke: {
        src: "issue",
        input: ({ context }) => ({ issue: context.issue }),
        onDone: [
          {
            guard: ({ event }) => passed(event.output),
            target: "searching",
            actions: assign({ title: ({ event }) => returnedOf(event.output)?.title }),
          },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    searching: {
      invoke: {
        src: "search",
        input: ({ context }) => ({ title: context.title ?? "" }),
        onDone: [
          {
            guard: ({ event }) => passed(event.output),
            target: "done",
            actions: assign({
              duplicates: ({ event }) => returnedOf(event.output)?.issues.map((issue) => issue.number),
            }),
          },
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
  output: ({ context }) => ({ duplicates: context.duplicates ?? [] }),
});
