import { assign } from "xstate";
import { z } from "zod";
import {
  fail,
  faultOf,
  isReady,
  jr2Setup,
  passed,
  returnedOf,
  script,
  workspace,
  worktree,
  type Workspaced,
} from "@jr2/orchestrator";

const runInput = z.object({ branch: z.string() });
type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;
type Context = BodyInput & { reason?: string };

const verifyTree = (context: BodyInput) => `${context.workspace.repos.app}/verify` as const;

// #region script
const verify = script(
  async ($, { scripts }) => {
    // Without the packages there is nothing to verify. A failure throws, and the Script ends `threw`.
    await $`pnpm install --frozen-lockfile`;

    // Each script runs, also when a different one fails. `nothrow` gives the failure as a value.
    const results = await Promise.all(
      scripts.map(async (name) => {
        const program = await $({ nothrow: true, env: { CI: "1" }, timeout: "15m" })`pnpm run ${name}`;
        $.log(`${name}: ${program.ok ? "passed" : "failed"}`);
        return { name, program };
      }),
    );

    const failed = results.filter(({ program }) => !program.ok);
    return {
      green: failed.length === 0,
      report: failed.map(({ name, program }) => `${name}:\n${program.stdout.slice(-3000)}`).join("\n\n"),
    };
  },
  {
    input: z.object({ scripts: z.array(z.string()) }),
    output: z.object({ green: z.boolean(), report: z.string() }),
    timeout: "30m",
    // A second install and a second test do no harm, so jr2 can run the whole Script again.
    idempotent: true,
  },
);
// #endregion script

const body = jr2Setup({
  types: {} as { input: BodyInput; context: Context },
  actors: { cut: worktree(), verify, fail: fail() },
}).createMachine({
  id: "verify",
  context: ({ input }) => input,
  on: { "workspace.lost": ".lost" },
  initial: "cutting",
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({ path: verifyTree(context), branch: context.branch }),
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "verifying" }, { target: "notCut" }],
      },
    },
    // #region state
    verifying: {
      invoke: {
        src: "verify",
        input: ({ context }) => ({ worktree: verifyTree(context), scripts: ["typecheck", "lint", "test"] }),
        onDone: [
          { guard: ({ event }) => returnedOf(event.output)?.green === true, target: "done" },
          // The function returned, and a script of the Repo failed.
          {
            guard: ({ event }) => passed(event.output),
            target: "failed",
            actions: assign({ reason: ({ event }) => returnedOf(event.output)?.report }),
          },
          // The function did not return: `threw`, `invalid`, `timeout` or `unknown`.
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    // #endregion state
    done: { type: "final" },
    // Not final states: each one fails the run, and the run ends `failed`.
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    failed: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: context.reason ?? "the Script did not succeed" }) },
    },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
});

export const machine = workspace(body, {
  input: runInput,
  egress: ["registry.npmjs.org"],
  repos: { app: "https://github.com/<you>/app.git" },
});
