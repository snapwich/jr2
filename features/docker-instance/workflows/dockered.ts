// A Workspace with rootless Docker access (ADR-0085): its Agent's programs reach the Docker daemon
// of the Sandbox at `DOCKER_HOST`. The body cuts one Worktree and runs one Turn, which the scripted
// model holds open: each scenario releases the Agent's `bash` calls, so each Docker command runs
// where Workspace code runs, in the Agent's own domain.

import { z } from "zod";
import { agent, defineEvent, fail, isReady, jr2Setup, workspace, worktree, type Workspaced } from "@jr2/orchestrator";
import type { HostInjectedInput } from "@jr2/orchestrator";

const finish = defineEvent({ name: "finish", input: z.object({ summary: z.string() }) });

const coder = agent({
  model: "fake/model-x",
  description: "The Docker tier's worker: runs Docker from its Worktree and picks from its Menu.",
  instructions: `You work in the named worktree, and your Working tools run in its Sandbox, which has
a Docker daemon. You MUST end your turn by calling exactly one of the tools your Menu offers.`,
});

type BodyInput = Workspaced<HostInjectedInput, "app">;

const body = jr2Setup({
  types: {} as { context: BodyInput; input: BodyInput },
  events: [finish],
  actors: { cut: worktree(), coder, fail: fail() },
}).createMachine({
  id: "body",
  context: ({ input }) => input,
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" } },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: { path: "/work/app/feat-e2e", branch: "feat-e2e" },
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "coding" }, { target: "notCut" }],
      },
    },
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    coding: {
      invoke: {
        src: "coder",
        input: () => ({ cwd: "/work/app/feat-e2e", prompt: "use Docker", continue: true }),
      },
      on: { finish: { target: "finished" }, "agent.fault": { target: "faulted" } },
    },
    finished: { type: "final", output: { outcome: "finished" } },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
    faulted: { invoke: { src: "fail", input: { reason: "the coder's Turn could not go on" } } },
  },
  output: ({ event }) => (event as { output?: { outcome: string } }).output,
});

export const machine = workspace(body, {
  image: import.meta.resolve("../images/dockercli"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
  docker: "rootless",
});
