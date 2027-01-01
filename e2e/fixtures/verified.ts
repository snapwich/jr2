// A Script on the commit of its input, and one in the Sandbox (ADR-0090), in a `workspace()` with a Repo Slot. With no
// cluster it loads and `jr2 check` prints it. The @kind tier runs a Script.

import { jr2Setup, script, workspace, type HostInjectedInput, type Workspaced } from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";

type BodyInput = Workspaced<HostInjectedInput, "app">;

const verify = script(
  async ($, { suite }) => {
    const tests = await $({ nothrow: true })`npm run ${suite}`;
    return { passed: tests.ok };
  },
  { input: z.object({ suite: z.string() }), output: z.object({ passed: z.boolean() }), pin: true, timeout: "10m" },
);

const head = script(async ($) => (await $`git rev-parse HEAD`).stdout.trim(), { output: z.string(), idempotent: true });

const body = jr2Setup({
  types: {} as { context: BodyInput & { sha: string }; input: BodyInput },
  actors: { head, verify },
}).createMachine({
  id: "body",
  context: ({ input }) => ({ ...input, sha: "" }),
  initial: "reading",
  on: { "workspace.lost": ".ended" },
  states: {
    reading: {
      invoke: {
        src: "head",
        input: ({ context }) => ({ worktree: `${context.workspace.repos.app}/default` }),
        onDone: {
          target: "verifying",
          actions: assign({
            sha: ({ event }) => (event.output.outcome === "returned" ? (event.output.value as string) : ""),
          }),
        },
        onError: "ended",
      },
    },
    verifying: {
      invoke: {
        src: "verify",
        input: ({ context }) => ({
          worktree: `${context.workspace.repos.app}/default`,
          sha: context.sha,
          suite: "test",
        }),
        onDone: "ended",
        onError: "ended",
      },
    },
    ended: { type: "final" },
  },
});

export const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });
