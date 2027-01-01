// The kind tier's Command pod workflow (ADR-0068, ADR-0084): a credentialed command that listens
// on a port of its Command pod while an Agent of the same Workspace works in the Sandbox. The state
// invokes both: the command runs until the state exits, so the step finds its pod live, proves
// that the port answers a probe from that pod itself, and then has the Agent's bash dial the pod's
// address and port. The Agent's `finish` exits the state, which stops the command (ADR-0067).
//
// The listener is the Sandbox Image's own node (jr2 brings no node into a pod, ADR-0037), and the
// command names `echo-token`, so it is a credentialed command and runs in a Command pod of its own
// (ADR-0068). Each connection gets one line, `jr2-command-pod`, which a probe looks for.

import { z } from "zod";
import {
  agent,
  command,
  defineEvent,
  fail,
  jr2Setup,
  secret,
  workspace,
  type HostInjectedInput,
  type Workspaced,
  isReady,
  worktree,
} from "@jr2/orchestrator";
import { coder } from "./_agents.ts";

/** The seed Repo (`lib/seed.ts`), bound as every kind workflow binds it. */
const SEED = { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" };

/** The port where the command listens in its Command pod. A step reads the same number. */
const LISTEN_PORT = 7219;

const finish = defineEvent({ name: "finish", input: z.object({ summary: z.string() }) });
type BodyInput = Workspaced<HostInjectedInput, "app">;

const WORKTREE = "/work/app/listening";

const body = jr2Setup({
  types: {} as { context: BodyInput; input: BodyInput },
  events: [finish],
  actors: {
    cut: worktree(),
    coder: agent(coder),
    fail: fail(),
    listen: command(
      ["node", "-e", `require("net").createServer((s)=>s.end("jr2-command-pod\\n")).listen(${LISTEN_PORT},"0.0.0.0")`],
      { secrets: { TOKEN: secret("echo-token") } },
    ),
  },
}).createMachine({
  id: "body",
  context: ({ input }) => input,
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" } },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: { path: WORKTREE, branch: "listening" },
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "listening" }, { target: "notCut" }],
      },
    },
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    // The command and the Agent's Turn run at the same time; `finish` exits the state and stops
    // the command.
    listening: {
      invoke: [
        { src: "listen", input: { worktree: WORKTREE } },
        { src: "coder", input: () => ({ cwd: WORKTREE, prompt: "probe the network" }) },
      ],
      on: { finish: "finished", "agent.fault": "faulted" },
    },
    finished: { type: "final" },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
    faulted: { invoke: { src: "fail", input: { reason: "the coder's Turn could not go on" } } },
  },
});

export const machine = workspace(body, { repos: { app: SEED } });
