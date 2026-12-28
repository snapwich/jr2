// The body of each Workflow here. Its Workspace has no Repo Slot (ADR-0051), so its steps share `/work`. A command writes
// data.txt, the Agent writes notes.md with its Working tools (the scenario releases each call of the scripted model), and a second
// command reads the two files, so its output holds both lines only when each step had the one folder.

import { z } from "zod";
import { assign } from "xstate";
import {
  agent,
  command,
  defineEvent,
  fail,
  jr2Setup,
  type HostInjectedInput,
  type Workspaced,
} from "@jr2/orchestrator";

export const door = z.object({ mode: z.enum(["job"]), marker: z.string().regex(/^m-[a-z0-9]+$/) });
// `never`: no Repo Slot, so the handles are `{ repos: {} }`.
type BodyInput = Workspaced<HostInjectedInput & z.infer<typeof door>, never>;
type BodyContext = BodyInput & { prepared?: unknown; summary?: string; collected?: unknown };

const drafted = defineEvent({ name: "drafted", input: z.object({ summary: z.string() }) });

export const body = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput; output: unknown },
  events: [drafted],
  actors: {
    prepare: command(["sh", "-c", "printf 'from the command\\n' > data.txt && pwd"]),
    writer: agent({
      model: "fake/model-x",
      description: "The @kind tier's writer: works in /work and picks from its Menu.",
      instructions: "You write one file in the current folder. End your Turn with one of the tools of your Menu.",
    }),
    collect: command(["cat", "data.txt", "notes.md"]),
    fail: fail(),
  },
}).createMachine({
  id: "noted",
  context: ({ input }) => input,
  initial: "preparing",
  on: { "workspace.lost": ".lost", "agent.fault": ".faulted" },
  states: {
    preparing: {
      invoke: {
        src: "prepare",
        onDone: { target: "writing", actions: assign({ prepared: ({ event }) => event.output }) },
      },
    },
    writing: {
      invoke: { src: "writer", input: { prompt: "write notes.md" } },
      on: { drafted: { target: "collecting", actions: assign({ summary: ({ event }) => event.summary }) } },
    },
    collecting: {
      invoke: {
        src: "collect",
        onDone: { target: "settled", actions: assign({ collected: ({ event }) => event.output }) },
      },
    },
    settled: { type: "final" },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
    faulted: { invoke: { src: "fail", input: { reason: "an Agent's Turn could not go on" } } },
  },
  output: ({ context }: { context: BodyContext }) => ({
    prepared: context.prepared,
    summary: context.summary,
    collected: context.collected,
  }),
});
