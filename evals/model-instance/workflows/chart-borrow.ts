// The chart-borrow claim (ADR-0070, ADR-0090): a planner whose Open body lends a Query writes a Chart
// that runs the Query with its input, and that ends where the Query's outcome says. The text that
// tells it how is jr2's (the three lines of the Chart briefing on a lent Script or a lent Query, and
// the door's report), so it is what the claim measures; the prompt below is fixed data.
//
// A Chart wrapper. Its `workspace: "none"` planner has one pick, `run_chart { chart }`. The Open body
// lends ONE Effect, the Query `payment`, and allows no model, so a Chart there has no Agent: its one
// possible work is the Query. A Query and not a Script, because it needs no Workspace: a trial has no
// Sandbox, and the three lines are the same for the two. The prompt gives what only the author of the
// Query knows (the key that it takes). It does not name the slot, a guard, an outcome or a reference.
//
// The wrapper runs the SAME Chart two times, and that is the measurement: no one reads the Chart's
// text. First with an order that the order system has, so the Query settles `returned`; then with one
// that it does not have, so the Query settles `threw`. The Chart's output must say "found" and then
// "not found", each time with what the lookup said. A Chart with no guard, or with a guard that is
// never true, ends at one end both times. What the lookup says of the known order is a text that the
// step makes for each trial, so a Chart that did not run the Query cannot have it.
//
// The two bodies run below the planner's state, so the pick is outstanding while they run (ADR-0024).
// The door's refusal is the pick's answer, and the planner picks again, at most MAX_CHARTS times. The
// claim reads the first Chart that runs to an end with the known order (`evals/lib/model-chart.ts`).
//
// Filename `chart-borrow.ts` → workflow "chart-borrow".

import { z } from "zod";
import { assign } from "xstate";
import {
  agent,
  chartSchemaFor,
  defineEvent,
  fail,
  fromPick,
  jr2Setup,
  mcp,
  openBody,
  query,
  type HostInjectedInput,
  type OpenBodyDeclaration,
  type OpenBodyOutput,
} from "@jr2/orchestrator";
import { advisor } from "./_agents.ts";
import { dialFor, type ThinkingCell } from "./_profile.ts";

/** The order's record in the shop's order system, which the tier serves on the host
 * (`e2e/lib/fake-mcp.ts`). An order that it does not have is an error result, so the call throws. */
const record = mcp.call("orders", "lookup_order", {
  reads: true,
  input: z.object({ order_id: z.string() }),
  output: z.object({ order_id: z.string(), payment: z.string() }),
});

/** Is the order paid, and what does the order system say of it? */
const payment = query(
  async (calls, { order }) => {
    const { value } = await calls.record({ order_id: order });
    return { paid: value.payment.startsWith("paid"), says: value.payment };
  },
  {
    input: z.object({ order: z.string() }),
    output: z.object({ paid: z.boolean(), says: z.string() }),
    uses: { record },
    timeout: "1m",
  },
);

const declaration: OpenBodyDeclaration = {
  lends: { effects: ["payment"] },
  allows: { models: [], workspace: [] },
  ceilings: { turns: 1, wallClock: "3m", transitions: 50, fanOut: 2, size: 65536 },
};

const runChart = defineEvent({
  name: "run_chart",
  description: "Run this Chart. Its outcome is this call's answer.",
  input: z.object({ chart: chartSchemaFor(declaration) }),
});

/** How many Charts the planner may send before the trial ends. */
const MAX_CHARTS = 3;

const door = z.object({
  thinking: z.enum(["off", "on"]).default("off"),
  marker: z.string(),
  /** An order that the order system has. */
  known: z.string(),
  /** An order that it does not have. */
  absent: z.string(),
});

type Input = z.infer<typeof door> & HostInjectedInput;
/** `charts`: how many Charts the planner sent. `known` and `absent` of `ends`: how the Open body ended
 * with each order, for the Chart that the claim reads. */
type Ctx = Input & {
  charts: number;
  chart?: string;
  ends: { known?: OpenBodyOutput; absent?: OpenBodyOutput };
  report?: string[];
  fault?: string;
};

const ended = ({ event }: { event: unknown }): OpenBodyOutput => (event as { output: OpenBodyOutput }).output;
const refused = ({ event }: { event: unknown }): boolean => ended({ event }).outcome === "refused";
const errorOf = ({ event }: { event: unknown }): string => String((event as { error?: unknown }).error);

export const machine = jr2Setup({
  types: {} as { context: Ctx; input: Input },
  events: [runChart],
  actors: { fail: fail(), planner: agent(advisor), payment, body: openBody(declaration) },
}).createMachine({
  id: "chart-borrow",
  input: door,
  context: ({ input }) => ({ ...input, charts: 0, ends: {} }),
  initial: "planning",
  states: {
    planning: {
      invoke: {
        src: "planner",
        input: ({ context }) => ({
          prompt:
            `[${context.marker}] Our support team wants to see what the shop's order system says of the payment ` +
            `of an order. Write a Chart that looks up the payment of one order, and pick \`run_chart\` with it. ` +
            `The Chart's input holds the order's id as \`order\`, and the lookup takes the id as \`order\` too. ` +
            `If the lookup gives the payment, the Chart's output has \`verdict\` "found". If it does not, for ` +
            `example because there is no such order, the output has \`verdict\` "not found". In both cases the ` +
            `output also has \`answer\`: all that the lookup said.`,
          continue: true,
          ...dialFor(context.thinking as ThinkingCell),
        }),
      },
      on: {
        "agent.fault": {
          target: "faulted",
          actions: assign({ fault: ({ event }) => (event as { reason?: string }).reason }),
        },
      },
      initial: "ready",
      states: {
        ready: {
          on: {
            run_chart: {
              target: "known",
              actions: assign({ chart: ({ event }) => event.chart, charts: ({ context }) => context.charts + 1 }),
            },
          },
        },
        known: {
          invoke: {
            id: "known",
            src: "body",
            input: fromPick(runChart, ({ context }: { context: Ctx }) => ({ order: context.known })),
            onDone: [
              {
                guard: ({ context, event }) => refused({ event }) && context.charts >= MAX_CHARTS,
                target: "#chart-borrow.refused",
                actions: assign({ report: ({ event }) => (event.output as { report?: string[] }).report }),
              },
              // The planner is at Rest again, so its pick is answered with the report.
              {
                guard: refused,
                target: "ready",
                actions: assign({ report: ({ event }) => (event.output as { report?: string[] }).report }),
              },
              {
                guard: ({ event }) => ended({ event }).outcome === "done",
                target: "absent",
                actions: assign({ ends: ({ event }) => ({ known: ended({ event }) }) }),
              },
              // A ceiling: the Chart did not end, so the second order says nothing more.
              {
                target: "#chart-borrow.ran",
                actions: assign({ ends: ({ event }) => ({ known: ended({ event }) }) }),
              },
            ],
            onError: { target: "#chart-borrow.ran", actions: assign({ fault: errorOf }) },
          },
        },
        absent: {
          invoke: {
            id: "absent",
            src: "body",
            input: ({ context }: { context: Ctx }) => ({ chart: context.chart!, order: context.absent }),
            onDone: {
              target: "#chart-borrow.ran",
              actions: assign({ ends: ({ context, event }) => ({ ...context.ends, absent: ended({ event }) }) }),
            },
            onError: { target: "#chart-borrow.ran", actions: assign({ fault: errorOf }) },
          },
        },
      },
    },
    ran: { type: "final", output: ({ context }) => ({ outcome: "ran", charts: context.charts, ends: context.ends }) },
    refused: {
      type: "final",
      output: ({ context }) => ({ outcome: "refused", charts: context.charts, report: context.report }),
    },
    faulted: {
      invoke: {
        src: "fail",
        input: ({ context }) => ({
          reason: "the Agent's Turn could not go on",
          detail: { outcome: "faulted", charts: context.charts, reason: context.fault },
        }),
      },
    },
  },
  output: ({ event }) => (event as { output?: { outcome: string } }).output,
});
