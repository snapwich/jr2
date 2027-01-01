// The kind tier's Chart that borrows a Script and a Query (ADR-0070, ADR-0090). A Menu-only planner writes the Chart: its
// pick `run_chart` carries the text, which the scenario gives to the scripted model (`e2e/fixtures/charts/borrow*`). The
// Open body lends `measure` and `list`. The Machine also has `hidden`, which it does not lend, so a Chart that names it is
// refused at the door, and the planner reads the report as the answer of its pick. The Workspace has no Repo Slot.

import { hostname } from "node:os";
import {
  agent,
  chartSchemaFor,
  defineEvent,
  fail,
  fromPick,
  jr2Setup,
  openBody,
  query,
  script,
  workspace,
  type HostInjectedInput,
  type OpenBodyDeclaration,
  type OpenBodyOutput,
  type Workspaced,
} from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";
import { uses } from "../lib/pages.ts";
import { advisor } from "./_agents.ts";

const door = z.object({ marker: z.string().regex(/^m-[a-z0-9]+$/) });
type BodyInput = Workspaced<HostInjectedInput & z.infer<typeof door>, never>;
type BodyContext = BodyInput & { result?: OpenBodyOutput };

const declaration = {
  lends: { effects: ["measure", "list"] },
  allows: { models: [], workspace: [] },
  ceilings: { turns: 1, wallClock: "10m", transitions: 20, fanOut: 2, size: 65536 },
} satisfies OpenBodyDeclaration;

const runChart = defineEvent({
  name: "run_chart",
  description: "Run this Chart. Its outcome is this call's answer.",
  input: z.object({ chart: chartSchemaFor(declaration) }),
});

const measure = script(
  async ($, { text }) => {
    await $.write("given.txt", text);
    const [counted, ran] = [await $`wc -c given.txt`, await $`uname -n`];
    return { characters: Number(counted.stdout.split(" ")[0]), sandbox: ran.stdout.trim(), pod: hostname() };
  },
  {
    input: z.object({ text: z.string().max(1000) }),
    output: z.object({ characters: z.number(), sandbox: z.string(), pod: z.string() }),
  },
);

const list = query(
  async (calls, { marker, most }) => {
    const items: string[] = [];
    for (let page: number | null = 1; page !== null && page <= most; ) {
      const { value }: { value: { items: string[]; next: number | null } } = await calls.page({ marker, page });
      items.push(...value.items);
      page = value.next;
    }
    return { items, pod: hostname() };
  },
  {
    input: door.extend({ most: z.number().int().max(3) }),
    output: z.object({ items: z.array(z.string()), pod: z.string() }),
    uses: { page: uses.page },
    timeout: "2m",
  },
);

const body = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput; output: unknown },
  events: [runChart],
  actors: {
    planner: agent(advisor),
    measure,
    list,
    hidden: script(async () => true, { output: z.boolean() }),
    body: openBody(declaration),
    fail: fail(),
  },
}).createMachine({
  id: "borrowed",
  context: ({ input }) => input,
  initial: "planning",
  on: { "workspace.lost": ".lost", "agent.fault": ".faulted" },
  states: {
    planning: {
      invoke: { src: "planner", input: { prompt: "write a Chart, and pick run_chart with it", continue: true } },
      initial: "ready",
      states: {
        ready: { on: { run_chart: "running" } },
        running: {
          invoke: {
            src: "body",
            input: fromPick(runChart, ({ context }: { context: BodyContext }) => ({ marker: context.marker })),
            onDone: [
              {
                guard: ({ event }) => (event.output as OpenBodyOutput).outcome === "done",
                target: "#borrowed.settled",
                actions: assign({ result: ({ event }) => event.output as OpenBodyOutput }),
              },
              // The planner is at Rest again, so its pick is answered with the report.
              { target: "ready", actions: assign({ result: ({ event }) => event.output as OpenBodyOutput }) },
            ],
          },
        },
      },
    },
    settled: { type: "final" },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
    faulted: { invoke: { src: "fail", input: { reason: "the planner's Turn could not go on" } } },
  },
  output: ({ context }: { context: BodyContext }) => context.result,
});

export const machine = workspace(body, { input: door });
