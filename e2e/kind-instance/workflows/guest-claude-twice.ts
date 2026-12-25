// Two Turns of one conversation of the Claude Code Agent (ADR-0086, ADR-0057), with a Gate between
// them. Claude Code keeps its session in the Sandbox, under the image user's `~/.claude`, and the
// Harness copies the session's file into the Custodian at the end of each Turn. On the tier's Sandbox
// Image (no USER), HOME is an emptyDir volume of the pod, so a new pod of the Sandbox loses the file.
// The Gate `resume` holds the Machine between the Turns, so a scenario can delete the file in the
// Sandbox first, as a new pod would lose it: the second Turn then resumes from the Custodian's copy.
// `parked` is not final, so the Workspace stays.

import { z } from "zod";
import {
  agent,
  defineEvent,
  fail,
  isReady,
  jr2Setup,
  sentBy,
  workspace,
  worktree,
  type HostInjectedInput,
  type Workspaced,
} from "@jr2/orchestrator";
import { claudeCoder } from "./_agents.ts";
import { GUEST_WORKTREE } from "./_guest.ts";

const finish = defineEvent({ name: "finish", input: z.object({ summary: z.string() }) });
const ship = defineEvent({ name: "ship", input: z.object({ summary: z.string() }) });
const go = defineEvent({ name: "go", input: z.object({}) });

type BodyInput = Workspaced<HostInjectedInput, "app">;

const body = jr2Setup({
  types: {} as { context: BodyInput; input: BodyInput },
  events: [finish, ship, go],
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
      invoke: { src: "coder", input: () => ({ cwd: GUEST_WORKTREE, prompt: "implement the thing", continue: true }) },
      on: { finish: { target: "resting" } },
    },
    // No Turn here: the scenario changes the Sandbox, then answers the Gate.
    resting: {
      invoke: { src: "gate", id: "resume" },
      on: { go: { target: "shipping", guard: sentBy("resume") } },
    },
    shipping: {
      // The SAME conversation as `coding`'s (ADR-0057).
      invoke: { src: "coder", input: () => ({ cwd: GUEST_WORKTREE, prompt: "now ship it", continue: true }) },
      on: { ship: { target: "parked" } },
    },
    parked: {},
    faulted: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
});

export const machine = workspace(body, {
  image: import.meta.resolve("../images/claude-code"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
