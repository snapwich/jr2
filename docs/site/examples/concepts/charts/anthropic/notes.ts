import { assign } from "xstate";
import { z } from "zod";
import { agent, chartSchema, fail, jr2Setup, openBody, type OpenBodyOutput } from "@jr2/orchestrator";

const model = "anthropic/claude-haiku-5-5";

// The run input. The field `chart` is the TOML text of a Chart.
const door = z.object({ topic: z.string(), chart: chartSchema });

type Input = z.infer<typeof door>;
type Context = Input & { result?: OpenBodyOutput };

export const machine = jr2Setup({
  types: {} as { context: Context; input: Input },
  actors: {
    writer: agent({
      model,
      workspace: "none",
      instructions: "You write clear, short text for engineers.",
    }),
    // #region body
    // What a Chart can use: the Agent `writer`, the guard `below`, and the Gate. A Chart can add
    // its own Agents, with this model and with no Sandbox.
    body: openBody({
      lends: { agents: ["writer"], guards: ["below"], gate: true },
      allows: { models: [model], workspace: ["none"] },
      ceilings: { turns: 12, wallClock: "30m", transitions: 500, fanOut: 1, size: 65536 },
    }),
    // #endregion body
    fail: fail(),
  },
  guards: {
    // #region guard
    // True when `count` is less than `max`. A Chart gives both as params.
    below: (_: unknown, params: { count: number; max: number }) => params.count < params.max,
    // #endregion guard
  },
}).createMachine({
  id: "notes",
  input: door,
  context: ({ input }) => ({ ...input }),
  on: { "agent.fault": ".failed" },
  initial: "running",
  states: {
    running: {
      invoke: {
        src: "body",
        input: ({ context }: { context: Context }) => ({ chart: context.chart, topic: context.topic }),
        onDone: { target: "done", actions: assign({ result: ({ event }) => event.output as OpenBodyOutput }) },
      },
    },
    done: { type: "final" },
    failed: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
  },
  output: ({ context }) => context.result,
});
