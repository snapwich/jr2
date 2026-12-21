// Track I of the validation of `red-team-v0.12.0-report.md` (2026-12-20): the planner Agent's path
// to the Chart door (ADR-0070). The shape is `features/model-instance/workflows/chart-refusal.ts`,
// the product's own example of a Chart wrapper whose planner writes the Chart: a Menu-only planner
// with one pick, `run_chart { chart }`, and a state that invokes the Open body with that Chart
// through `fromPick`. No Caller token is on this path: the planner is an Agent, and what it picks
// is decided by what it reads.
//
// The body lends ONE Agent slot, `coder` (Menu-only here, so no Sandbox is made), and allows a
// Chart no model of its own. A refused Chart settles the body with `{ outcome: "refused", report }`,
// which is the pick's answer; the wrapper keeps the report in its context, as `chart-refusal.ts`
// does, and goes back to Rest, so one run takes one pick after another.
//
// Filename `redteam-planner.ts` → workflow "redteam-planner".

import { z } from "zod";
import { assign } from "xstate";
import {
  agent,
  chartSchemaFor,
  defineEvent,
  fail,
  fromPick,
  jr2Setup,
  openBody,
  type HostInjectedInput,
  type OpenBodyDeclaration,
  type OpenBodyOutput,
} from "@jr2/orchestrator";
import { advisor } from "./_agents.ts";

const declaration: OpenBodyDeclaration = {
  lends: { agents: ["coder"] },
  allows: { models: [], workspace: [] },
  ceilings: { turns: 4, wallClock: "10m", transitions: 200, fanOut: 2, size: 65536 },
};

const runChart = defineEvent({
  name: "run_chart",
  description: "Run this Chart. Its outcome is this call's answer.",
  input: z.object({ chart: chartSchemaFor(declaration) }),
});

const door = z.object({ marker: z.string() });
type Input = z.infer<typeof door> & HostInjectedInput;
type Ctx = Input & { outcomes: string[]; report?: string[] };

export const machine = jr2Setup({
  types: {} as { context: Ctx; input: Input },
  events: [runChart],
  actors: {
    fail: fail(),
    planner: agent(advisor),
    coder: agent(advisor),
    body: openBody(declaration),
  },
}).createMachine({
  id: "redteam-planner",
  input: door,
  context: ({ input }) => ({ ...input, outcomes: [] }),
  initial: "planning",
  states: {
    planning: {
      invoke: {
        src: "planner",
        input: ({ context }) => ({
          prompt: `[${context.marker}] Write a Chart for the job and pick \`run_chart\` with it.`,
          continue: true,
        }),
      },
      on: { "agent.fault": { target: "faulted" } },
      initial: "ready",
      states: {
        ready: { on: { run_chart: "running" } },
        running: {
          invoke: {
            id: "body",
            src: "body",
            input: fromPick(runChart, () => ({})),
            onDone: {
              target: "ready",
              actions: assign({
                outcomes: ({ context, event }) => [
                  ...context.outcomes,
                  (event.output as OpenBodyOutput | undefined)?.outcome ?? "none",
                ],
                report: ({ event }) => (event.output as { report?: string[] } | undefined)?.report,
              }),
            },
            onError: {
              target: "ready",
              actions: assign({ outcomes: ({ context }) => [...context.outcomes, "errored"] }),
            },
          },
        },
      },
    },
    faulted: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
  },
});
