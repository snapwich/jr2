import { assign } from "xstate";
import { z } from "zod";
import {
  arg,
  bearer,
  command,
  fail,
  faultOf,
  file,
  fileAt,
  http,
  isReady,
  jr2Setup,
  passed,
  returnedOf,
  secret,
  text,
  workspace,
  worktree,
  type Workspaced,
} from "@jr2/orchestrator";

const runInput = z.object({
  branch: z.string(),
  sha: z.string().describe("The commit that you approved: a full commit id."),
  notes: z.string().describe("The sha256 of the NOTES.md that you approved."),
});
type Input = Workspaced<z.infer<typeof runInput>, "app">;
type Context = Input & { version?: string; reason?: string };

const releaseTree = (context: Input) => `${context.workspace.repos.app}/release` as const;
const manifest = z.object({ name: z.string(), version: z.string() });

const body = jr2Setup({
  types: {} as { context: Context; input: Input },
  actors: {
    cut: worktree(),
    // #region pin
    // A Command pod with no secret, on a clean clone of the approved commit.
    test: command(["node", "--test"], { pin: true, idempotent: true, timeout: "15m" }),
    // #endregion pin
    // #region output
    // stdout is JSON, and the schema reads it. A good output has `value` in place of `stdout`.
    readManifest: command(["npm", "pkg", "get", "name", "version"], { pin: true, output: manifest }),
    // #endregion output
    // #region secrets
    // The commit, and a file that jr2 writes beside it. The program finds the file with fileAt().
    publish: command(["npm", "publish", "--ignore-scripts", "--userconfig", fileAt("npmrc")], {
      pin: true,
      files: [{ to: "npmrc", text: text`//registry.npmjs.org/:_authToken=${secret("npm-token")}` }],
      tail: 0,
    }),
    // #endregion secrets
    // #region files
    // One file of the Worktree, and no commit. jr2 starts nothing when its sha256 is not the approved one.
    announce: command(
      ["gh", "release", "create", arg("tag"), "--repo", "<you>/app", "--notes-file", fileAt("NOTES.md")],
      {
        files: [{ to: "NOTES.md", from: "NOTES.md", sha256: arg("notes") }],
        secrets: { GH_TOKEN: secret("github-token") },
      },
    ),
    // #endregion files
    // #region upload
    // The same file as the body of a call. jr2 sends nothing when its sha256 is not the approved one.
    store: http({
      method: "PUT",
      url: "https://files.example.com/notes",
      auth: bearer(secret("files-token")),
      input: z.object({ tag: z.string(), notes: z.string() }),
      body: file<z.ZodObject<{ tag: z.ZodString; notes: z.ZodString }>>("NOTES.md", {
        segments: ({ tag }) => [`${tag}.md`],
        sha256: ({ notes }) => notes,
      }),
    }),
    // #endregion upload
    // #region no-worktree
    // No file and no commit: the program starts in an empty folder.
    deploy: command(["gh", "workflow", "run", "deploy.yml", "--repo", "<you>/app", "--ref", arg("tag")], {
      worktree: false,
      secrets: { GH_TOKEN: secret("github-token") },
    }),
    // #endregion no-worktree
    fail: fail(),
  },
}).createMachine({
  id: "release",
  context: ({ input }) => input,
  on: { "workspace.lost": ".lost" },
  initial: "cutting",
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({ path: releaseTree(context), branch: context.branch }),
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "testing" }, { target: "notCut" }],
      },
    },
    testing: {
      invoke: {
        src: "test",
        input: ({ context }) => ({ worktree: releaseTree(context), sha: context.sha }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "reading" },
          // faultOf gives the reason in words: the exit code and the end of stderr, or the reason of jr2.
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    // #region reading
    reading: {
      invoke: {
        src: "readManifest",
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
    // #endregion reading
    publishing: {
      invoke: {
        src: "publish",
        input: ({ context }) => ({ worktree: releaseTree(context), sha: context.sha }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "announcing" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    announcing: {
      invoke: {
        src: "announce",
        input: ({ context }) => ({
          worktree: releaseTree(context),
          tag: `v${context.version}`,
          notes: context.notes,
        }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "storing" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    storing: {
      invoke: {
        src: "store",
        input: ({ context }) => ({
          worktree: releaseTree(context),
          tag: `v${context.version}`,
          notes: context.notes,
        }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "deploying" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    deploying: {
      invoke: {
        src: "deploy",
        input: ({ context }) => ({ tag: `v${context.version}` }),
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
      invoke: { src: "fail", input: ({ context }) => ({ reason: context.reason ?? "a step did not succeed" }) },
    },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
});

export const machine = workspace(body, {
  input: runInput,
  // The Command pods of this Workspace reach these hosts too, and no other host.
  egress: ["registry.npmjs.org", "api.github.com"],
  repos: { app: "https://github.com/<you>/app.git" },
});
