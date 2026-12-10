// The kind tier's GPG workflow (ADR-0068): one Workspace with a credentialed command AND a
// GPG-signing push, started together, with no Agent. The command runs in a Command pod and the push
// in the Workspace's Effector, so a command's child is never alive beside the push's gpg-agent, and
// both complete. The body's final output carries both outcomes, and the wrapper
// forwards it, so a scenario reads them off `jr2 status`.
//
// Its one Repo Slot binds the seed's GPG push remote (`steps/seed.ts`), whose `git.credentials`
// entry names the deploy key that clones and pushes and the GPG key the Effector signs with
// (`jr2.config.ts`). The push runs in the `effector` container of the Custodian pod, whose Kit image
// holds git, ssh and gnupg. The command runs in a Command pod of the tier's image `images/effector`.
// `echo-token` is the tier's one Effect secret; the command names it by value.

import { z } from "zod";
import { assign } from "xstate";
import {
  command,
  defineEvent,
  fail,
  jr2Setup,
  push,
  secret,
  workspace,
  type HostInjectedInput,
  type Workspaced,
  isReady,
  worktree,
} from "@jr2/orchestrator";

/** The seed's GPG push remote (`steps/seed.ts`). */
const REMOTE = { url: "ssh://git@seed.jr2-e2e-seed.svc.cluster.local/srv/gpg.git", ref: "main" };

const door = z.object({ mode: z.literal("both"), marker: z.string().regex(/^m-[a-z0-9]+$/) });
type Door = z.infer<typeof door>;
type BodyInput = Workspaced<HostInjectedInput & Door, "app">;
type BodyContext = BodyInput & { command?: unknown; push?: unknown };

const unused = defineEvent({ name: "noop", input: z.object({}) });
const AUTHOR = ["-c", "'user.name=jr2 e2e'", "-c", "user.email=e2e@jr2.test"].join(" ");

const body = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput; output: unknown },
  events: [unused],
  actors: {
    cut: worktree(),
    fail: fail(),
    // In the Sandbox: the Agent's own work, committed.
    commit: command([
      "sh",
      "-c",
      `printf 'gpg work\\n' > work.txt && git add work.txt && git ${AUTHOR} commit -q -m 'the gpg work'`,
    ]),
    // In a Command pod: a credentialed command that takes a moment, so the two overlap in time.
    deploy: command(["sh", "-c", 'sleep 3; echo "deployed with $TOKEN"'], { env: { TOKEN: secret("echo-token") } }),
    // In the Workspace's Effector: signed with the entry's GPG key.
    publish: push({ sign: true }),
  },
}).createMachine({
  id: "gpgsigned",
  context: ({ input }) => input,
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" }, noop: ".settled" },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({
          path: `/work/app/gpgsigned-${context.marker}`,
          branch: `gpgsigned-${context.marker}`,
        }),
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "committing" }, { target: "notCut" }],
      },
    },
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    committing: {
      invoke: {
        src: "commit",
        input: ({ context }) => ({ worktree: `/work/app/gpgsigned-${context.marker}` }),
        onDone: "both",
      },
    },
    both: {
      type: "parallel",
      onDone: "settled",
      states: {
        deploying: {
          initial: "running",
          states: {
            running: {
              invoke: {
                src: "deploy",
                input: ({ context }) => ({ worktree: `/work/app/gpgsigned-${context.marker}` }),
                onDone: { target: "done", actions: assign({ command: ({ event }) => event.output }) },
              },
            },
            done: { type: "final" },
          },
        },
        publishing: {
          initial: "running",
          states: {
            running: {
              invoke: {
                src: "publish",
                input: ({ context }) => ({ worktree: `/work/app/gpgsigned-${context.marker}` }),
                onDone: { target: "done", actions: assign({ push: ({ event }) => event.output }) },
              },
            },
            done: { type: "final" },
          },
        },
      },
    },
    settled: { type: "final" },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
  output: ({ context }: { context: BodyContext }) => ({
    command: context.command ?? null,
    push: context.push ?? null,
  }),
});

export const machine = workspace(body, {
  input: door,
  repos: { app: REMOTE },
  effector: { image: import.meta.resolve("../images/effector") },
});
