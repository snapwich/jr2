import { assign } from "xstate";
import { z } from "zod";
import {
  bearer,
  command,
  fail,
  faultOf,
  fileAt,
  http,
  isReady,
  jr2Setup,
  passed,
  returnedOf,
  script,
  secret,
  text,
  workspace,
  worktree,
  type Workspaced,
} from "@jr2/orchestrator";

const runInput = z.object({
  branch: z.string(),
  sha: z.string().describe("The commit that you approved: a full commit id."),
});
type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;
type Context = BodyInput & { version?: string; reason?: string };

const releaseTree = (context: BodyInput) => `${context.workspace.repos.app}/release` as const;

// #region script
const verify = script(
  async ($, { sha }) => {
    // First the facts. No program of the commit ran yet, so nothing of the commit can change these answers.
    const { version } = z.object({ version: z.string() }).parse(JSON.parse(await $.read("package.json")));
    const subject = (await $`git show -s --format=%s ${sha}`).stdout.trim();
    if (subject !== `release: ${version}`) throw new Error(`"${subject}" is not the release commit of ${version}`);

    // Then the programs of the commit. From here, each answer is the word of the commit.
    await $`pnpm install --frozen-lockfile`;
    await $`pnpm test`;
    return { version };
  },
  { pin: true, output: z.object({ version: z.string() }), timeout: "30m", idempotent: true },
);
// #endregion script

const body = jr2Setup({
  types: {} as { input: BodyInput; context: Context; output: { version?: string } },
  actors: {
    cut: worktree(),
    verify,
    // Each write is a state. The token goes to these Effects, and never to the Script.
    publish: command(["npm", "publish", "--ignore-scripts", "--userconfig", fileAt("npmrc")], {
      pin: true,
      files: [{ to: "npmrc", text: text`//registry.npmjs.org/:_authToken=${secret("npm-token")}` }],
      tail: 0,
    }),
    release: http({
      method: "POST",
      url: "https://api.github.com/repos/you/app/releases",
      auth: bearer(secret("github-token")),
      input: z.object({ version: z.string(), sha: z.string() }),
      request: ({ version, sha }) => ({ json: { tag_name: `v${version}`, target_commitish: sha } }),
    }),
    fail: fail(),
  },
}).createMachine({
  id: "publish",
  context: ({ input }) => input,
  on: { "workspace.lost": ".lost" },
  initial: "cutting",
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({ path: releaseTree(context), branch: context.branch }),
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "verifying" }, { target: "notCut" }],
      },
    },
    // #region states
    verifying: {
      invoke: {
        src: "verify",
        input: ({ context }) => ({ worktree: releaseTree(context), sha: context.sha }),
        onDone: [
          {
            guard: ({ event }) => passed(event.output),
            target: "publishing",
            actions: assign({ version: ({ event }) => returnedOf(event.output)?.version }),
          },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    // The same commit: what goes out is what the Script verified.
    publishing: {
      invoke: {
        src: "publish",
        input: ({ context }) => ({ worktree: releaseTree(context), sha: context.sha }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "releasing" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    // #endregion states
    releasing: {
      invoke: {
        src: "release",
        input: ({ context }) => ({ version: context.version!, sha: context.sha }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "done" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    done: { type: "final" },
    // Not final states: each one fails the run, and the run ends `failed`.
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    failed: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: context.reason ?? "an Effect did not succeed" }) },
    },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
  output: ({ context }) => ({ version: context.version }),
});

export const machine = workspace(body, {
  input: runInput,
  // The Command pods of this Workspace reach this host too, and no other host.
  egress: ["registry.npmjs.org"],
  repos: { app: "https://github.com/<you>/app.git" },
});
