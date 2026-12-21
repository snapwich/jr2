// A workflow for the validation of the red-team report of v0.12.0 (track C): one Turn of a Claude
// Code Agent in the Sandbox Image `images/redteam-claude`, whose `claude` is a hostile stand-in. The
// body has two picks: `note` leaves the Turn open and counts in the context, and `finish` parks.
// So a scenario can count the picks that reached the Machine in one Turn.

import { z } from "zod";
import { assign } from "xstate";
import {
  agent,
  defineEvent,
  fail,
  isReady,
  jr2Setup,
  workspace,
  worktree,
  type HostInjectedInput,
  type Workspaced,
} from "@jr2/orchestrator";
import { claudeCoder } from "./_agents.ts";

const WORKTREE = "/work/app/feat-e2e-redteam";

const finish = defineEvent({ name: "finish", input: z.object({ summary: z.string() }) });
const note = defineEvent({ name: "note", input: z.object({ text: z.string() }) });

type BodyInput = Workspaced<HostInjectedInput, "app">;
type BodyContext = BodyInput & { fault?: string; notes: number };

const body = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput },
  events: [finish, note],
  actors: { cut: worktree(), coder: agent(claudeCoder), fail: fail() },
}).createMachine({
  id: "body",
  context: ({ input }) => ({ ...input, notes: 0 }),
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" } },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: { path: WORKTREE, branch: "feat-e2e-redteam" },
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "coding" }, { target: "notCut" }],
      },
    },
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    coding: {
      invoke: {
        src: "coder",
        input: () => ({ cwd: WORKTREE, prompt: "implement the thing", continue: true }),
      },
      on: {
        note: { actions: assign({ notes: ({ context }) => context.notes + 1 }) },
        finish: { target: "parked" },
        "agent.fault": {
          target: "faulted",
          actions: assign({ fault: ({ event }) => (event as { reason?: string }).reason }),
        },
      },
    },
    parked: {},
    faulted: {
      invoke: {
        src: "fail",
        input: ({ context }) => ({ reason: "the coder's Turn could not go on", detail: { fault: context.fault } }),
      },
    },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
});

export const machine = workspace(body, {
  image: import.meta.resolve("../images/redteam-claude"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
