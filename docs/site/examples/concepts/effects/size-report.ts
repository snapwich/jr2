import { assign } from "xstate";
import { z } from "zod";
import {
  bearer,
  fail,
  faultOf,
  http,
  isReady,
  jr2Setup,
  passed,
  query,
  returnedOf,
  script,
  secret,
  workspace,
  worktree,
  type Workspaced,
} from "@jr2/orchestrator";

const runInput = z.object({ branch: z.string(), pull: z.number().int() });
type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;
type Context = BodyInput & { bytes?: number; before?: number; reason?: string };

const sizeTree = (context: BodyInput) => `${context.workspace.repos.app}/size` as const;

// #region script
// A Script: it starts programs in the Sandbox, and returns a value.
const measure = script(
  async ($) => {
    await $`npm ci`;
    await $`npm run build`;
    const { stdout } = await $`du -sb dist`;
    return { bytes: Number(stdout.split("\t")[0]) };
  },
  { output: z.object({ bytes: z.number().int() }), timeout: "15m" },
);
// #endregion script

const auth = bearer(secret("tracker-token"));

// #region query
// A Query: it makes two calls that read, and the second one needs the answer of the first one.
const pullRequest = http({
  method: "GET",
  url: "https://tracker.example.com/api/pulls",
  auth,
  idempotent: true,
  input: z.object({ pull: z.number() }),
  request: ({ pull }) => ({ path: [String(pull)] }),
  output: z.object({ base: z.string() }),
});
const size = http({
  method: "GET",
  url: "https://tracker.example.com/api/sizes",
  auth,
  idempotent: true,
  input: z.object({ commit: z.string() }),
  request: ({ commit }) => ({ path: [commit] }),
  output: z.object({ bytes: z.number().int() }),
});
const baseline = query(
  async (calls, { pull }) => {
    const { value } = await calls.pullRequest({ pull });
    return (await calls.size({ commit: value.base })).value;
  },
  {
    input: z.object({ pull: z.number() }),
    output: z.object({ bytes: z.number().int() }),
    uses: { pullRequest, size },
  },
);
// #endregion query

// #region write
// A write: an Effect with a state of its own.
const comment = http({
  method: "POST",
  url: "https://tracker.example.com/api/pulls",
  auth,
  input: z.object({ pull: z.number(), text: z.string() }),
  request: ({ pull, text }) => ({ path: [String(pull), "comments"], json: { text } }),
});
// #endregion write

const body = jr2Setup({
  types: {} as { input: BodyInput; context: Context },
  actors: { cut: worktree(), measure, baseline, comment, fail: fail() },
}).createMachine({
  id: "size-report",
  context: ({ input }) => input,
  on: { "workspace.lost": ".lost" },
  initial: "cutting",
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({ path: sizeTree(context), branch: context.branch }),
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "measuring" }, { target: "notCut" }],
      },
    },
    // #region states
    measuring: {
      invoke: {
        src: "measure",
        input: ({ context }) => ({ worktree: sizeTree(context) }),
        onDone: [
          {
            guard: ({ event }) => passed(event.output),
            target: "comparing",
            actions: assign({ bytes: ({ event }) => returnedOf(event.output)?.bytes }),
          },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    comparing: {
      invoke: {
        src: "baseline",
        input: ({ context }) => ({ pull: context.pull }),
        onDone: [
          {
            guard: ({ event }) => passed(event.output),
            target: "commenting",
            actions: assign({ before: ({ event }) => returnedOf(event.output)?.bytes }),
          },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    commenting: {
      invoke: {
        src: "comment",
        input: ({ context }) => ({
          pull: context.pull,
          text: `The build has ${context.bytes} bytes. It had ${context.before} bytes before.`,
        }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "done" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    // #endregion states
    done: { type: "final" },
    // Not final states: each one fails the run, and the run ends `failed`.
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    failed: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: context.reason ?? "an Effect did not succeed" }) },
    },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
});

export const machine = workspace(body, {
  input: runInput,
  egress: ["registry.npmjs.org"],
  repos: { app: "https://github.com/you/app.git" },
});
