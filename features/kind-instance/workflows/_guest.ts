// The body of the guest harness's workflows (`guest-claude`, `guest-noclaude`; ADR-0086): it cuts a
// Worktree and asks the Claude Code Agent (`claudeCoder`) for ONE Turn. The Agent's pick `finish`
// parks the body, and `parked` is not final, so the Workspace and its Custodian stay: a scenario
// reads the Turn's Settlement from the Harness, and finds the Agent's files in the Sandbox.
//
// The Turn says `continue`, so jr2 mints its structural id, `<runId>/body/coder` (ADR-0057), and the
// steps read the Harness at `/agents/coder/<runId>/body/coder`, as the other bodies of the tier.
//
// A fault of the Turn fails the run with the fault's words in the Failure's detail (ADR-0073): an
// Agent whose Sandbox Image has no `claude` ends there.
//
// `_`-prefixed, so workflow discovery skips it: this module is imported, never registered.

import { z } from "zod";
import { assign } from "xstate";
import {
  agent,
  defineEvent,
  fail,
  isReady,
  jr2Setup,
  worktree,
  type HostInjectedInput,
  type Workspaced,
} from "@jr2/orchestrator";
import { claudeCoder } from "./_agents.ts";

/** The Worktree where the Claude Code Agent works. */
export const GUEST_WORKTREE = "/work/app/feat-e2e-guest";

const finish = defineEvent({ name: "finish", input: z.object({ summary: z.string() }) });

type BodyInput = Workspaced<HostInjectedInput, "app">;
type BodyContext = BodyInput & { fault?: string };

export const guestBody = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput },
  events: [finish],
  actors: { cut: worktree(), coder: agent(claudeCoder), fail: fail() },
}).createMachine({
  id: "body",
  context: ({ input }) => input,
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" } },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: { path: GUEST_WORKTREE, branch: "feat-e2e-guest" },
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "coding" }, { target: "notCut" }],
      },
    },
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    coding: {
      invoke: {
        src: "coder",
        input: () => ({ cwd: GUEST_WORKTREE, prompt: "implement the thing", continue: true }),
      },
      on: {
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
