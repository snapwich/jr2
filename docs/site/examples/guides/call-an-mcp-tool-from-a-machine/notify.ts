import { assign } from "xstate";
import { z } from "zod";
import { fail, faultOf, jr2Setup, mcp, passed, returnedOf } from "@jr2/orchestrator";

const door = z.object({ channel: z.string().describe("The channel's name."), text: z.string() });
type Input = z.infer<typeof door>;
type Context = Input & { id?: string; reason?: string };

export const machine = jr2Setup({
  types: {} as { context: Context; input: Input },
  actors: {
    // #region output
    // The tool changes nothing: `reads: true`. The schema reads its result, and the output has `value`.
    find: mcp.call("slack-acme", "find_channel", {
      input: z.object({ query: z.string() }),
      reads: true,
      output: z.object({ channels: z.array(z.object({ id: z.string(), name: z.string() })) }),
    }),
    // #endregion output
    post: mcp.call("slack-acme", "post_message", { input: z.object({ channel: z.string(), text: z.string() }) }),
    fail: fail(),
  },
}).createMachine({
  id: "notify",
  input: door,
  context: ({ input }) => input,
  initial: "finding",
  states: {
    // #region finding
    finding: {
      invoke: {
        src: "find",
        input: ({ context }) => ({ query: context.channel }),
        onDone: [
          {
            guard: ({ event }) => passed(event.output),
            target: "found",
            actions: assign({
              id: ({ event, context }) =>
                returnedOf(event.output)?.channels.find((channel) => channel.name === context.channel)?.id,
            }),
          },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    // #endregion finding
    found: {
      always: [
        { guard: ({ context }) => context.id !== undefined, target: "posting" },
        { target: "failed", actions: assign({ reason: "the server has no channel of that name" }) },
      ],
    },
    // The post is a write, so it has a state of its own, and jr2 sends it at most one time.
    posting: {
      invoke: {
        src: "post",
        input: ({ context }) => ({ channel: context.id!, text: context.text }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "done" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    done: { type: "final" },
    // Not a final state: the run ends `failed`, with the reason.
    failed: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: context.reason ?? "the message did not go out" }) },
    },
  },
});
