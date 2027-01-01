// workflows/repo-chart.ts: a Chart wrapper that lends a Script and a Query. A Chart decides the
// order and the routes. The programs, the calls and the secret stay in this file.
import { assign } from "xstate";
import { z } from "zod";
import {
  bearer,
  chartSchema,
  fail,
  http,
  jr2Setup,
  openBody,
  query,
  script,
  secret,
  workspace,
  worktree,
  type OpenBodyOutput,
  type Workspaced,
} from "@jr2/orchestrator";

const door = z.object({ branch: z.string(), chart: chartSchema });
type BodyInput = Workspaced<z.infer<typeof door>, "app">;
type Context = BodyInput & { result?: OpenBodyOutput };

// #region lent
// The Script. A Chart chooses only which npm scripts run.
const verify = script(
  async ($, { scripts }) => {
    await $`npm ci`;
    for (const name of scripts) await $`npm run ${name}`;
    return { ran: scripts.length };
  },
  {
    input: z.object({ scripts: z.array(z.enum(["typecheck", "lint", "test"])).min(1) }),
    output: z.object({ ran: z.number().int() }),
    timeout: "15m",
    idempotent: true,
  },
);

// The Query. A Chart chooses only the branch.
const reviews = query(
  async (calls, { branch }) => {
    const { value } = await calls.pulls({ branch });
    return { approved: value.some((pull) => pull.approved) };
  },
  {
    input: z.object({ branch: z.string().max(200) }),
    output: z.object({ approved: z.boolean() }),
    uses: {
      pulls: http({
        method: "GET",
        url: "https://tracker.example.com/api/pulls",
        auth: bearer(secret("tracker-token")),
        idempotent: true,
        input: z.object({ branch: z.string() }),
        request: ({ branch }) => ({ query: { branch } }),
        output: z.array(z.object({ approved: z.boolean() })),
      }),
    },
  },
);
// #endregion lent

// #region body
const body = jr2Setup({
  types: {} as { input: BodyInput; context: Context },
  actors: {
    cut: worktree({ expect: "existing" }),
    verify,
    reviews,
    body: openBody({
      // A Script and a Query are Effects, so their slots are in `effects`.
      lends: { effects: ["cut", "verify", "reviews"], fail: true },
      allows: { models: [], workspace: [] },
      ceilings: { turns: 1, wallClock: "1h", transitions: 50, fanOut: 2, size: 65536 },
    }),
    fail: fail(),
  },
}).createMachine({
  id: "repo-chart",
  context: ({ input }) => input,
  on: { "workspace.lost": ".lost" },
  initial: "running",
  states: {
    running: {
      invoke: {
        src: "body",
        // The Chart reads the branch as {{input.branch}}.
        input: ({ context }: { context: Context }) => ({ chart: context.chart, branch: context.branch }),
        onDone: { target: "done", actions: assign({ result: ({ event }) => event.output as OpenBodyOutput }) },
      },
    },
    done: { type: "final" },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
  output: ({ context }) => context.result,
});
// #endregion body

export const machine = workspace(body, {
  input: door,
  egress: ["registry.npmjs.org"],
  repos: { app: "https://github.com/<you>/app.git" },
});
