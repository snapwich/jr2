// One Turn of the Claude Code Agent whose pick ENDS the run (ADR-0086, ADR-0021): `finish` moves the
// body to its final state, so the Workspace is torn down while the Turn's `claude` still exits. The
// other workflows of the guest harness park after the pick, and their Sandbox outlives the Turn.

import { z } from "zod";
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
import { GUEST_WORKTREE } from "./_guest.ts";

const finish = defineEvent({ name: "finish", input: z.object({ summary: z.string() }) });

type BodyInput = Workspaced<HostInjectedInput, "app">;

const body = jr2Setup({
  types: {} as { context: BodyInput; input: BodyInput },
  events: [finish],
  actors: { cut: worktree(), coder: agent(claudeCoder), fail: fail() },
}).createMachine({
  id: "body",
  context: ({ input }) => input,
  on: { "workspace.lost": { target: ".lost" }, "agent.fault": { target: ".faulted" } },
  initial: "cutting",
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
      invoke: { src: "coder", input: () => ({ cwd: GUEST_WORKTREE, prompt: "implement the thing" }) },
      on: { finish: { target: "finished" } },
    },
    finished: { type: "final" },
    faulted: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
});

export const machine = workspace(body, {
  image: import.meta.resolve("../images/claude-code"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
