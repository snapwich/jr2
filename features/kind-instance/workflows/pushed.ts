// The kind tier's PUSH workflow (ADR-0067, ADR-0068): a signed push from the Effector of the
// Workspace's Custodian to the seed's push remote over ssh, with no Agent. The body's final output
// carries what the Machine routed on, and the wrapper forwards it, so a scenario reads it off
// `jr2 status`.
//
//   signed    the body commits in the Sandbox, leaves an edit and an untracked file, and reads
//             `git status` (`before`); then waits on its `hold` Gate, so the step reads the pods
//             while they are live (the run's Workspace goes once the run settles); then a signed
//             push; then reads the Worktree again (`after`). The step verifies the published commit
//             on the remote with the signing key as the one allowed signer, and that the sync moved
//             the branch to it while the files, the index and HEAD did not change.
//   diverged  the body commits, pushes signed, then amends the commit it pushed (the history
//             rewrite the paragraph after a signed push warns of) and pushes again: `diverged`,
//             and the remote still holds the first push.
//
// Its one Repo Slot binds the seed's push remote (`steps/seed.ts`), whose `git.credentials` entry
// names the deploy key that clones and pushes and the key the Effector signs with
// (`jr2.config.ts`). The push runs in the `effector` container of the Custodian pod, whose Kit image
// holds git and ssh, and which reads the commit from the Sandbox's guest agent (ADR-0068). The
// setup commands run in the Sandbox's `sandbox` container, through its guest agent, as the Agent's
// programs do.

import { z } from "zod";
import { assign } from "xstate";
import {
  command,
  defineEvent,
  fail,
  jr2Setup,
  push,
  workspace,
  type HostInjectedInput,
  type Workspaced,
  isReady,
  worktree,
} from "@jr2/orchestrator";

/** The seed's push remote (`steps/seed.ts`). */
const REMOTE = { url: "ssh://git@seed.jr2-e2e-seed.svc.cluster.local/srv/push.git", ref: "main" };

const door = z.object({ mode: z.enum(["signed", "diverged"]), marker: z.string().regex(/^m-[a-z0-9]+$/) });
type Door = z.infer<typeof door>;
type BodyInput = Workspaced<HostInjectedInput & Door, "app">;
type BodyContext = BodyInput & { first?: unknown; second?: unknown; before?: unknown; after?: unknown };

const unused = defineEvent({ name: "noop", input: z.object({}) });
const go = defineEvent({ name: "go", input: z.object({}) });
const AUTHOR = ["-c", "'user.name=jr2 e2e'", "-c", "user.email=e2e@jr2.test"].join(" ");

/** What the Worktree looks like, read in the Sandbox: status, the files, HEAD. */
const LOOK =
  'git status --porcelain; echo "--"; cat work.txt notes.txt; echo "--"; git rev-parse HEAD; git symbolic-ref HEAD';

const body = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput; output: unknown },
  events: [unused, go],
  actors: {
    cut: worktree(),
    fail: fail(),
    // In the Sandbox: the Agent's own work, committed.
    commit: command([
      "sh",
      "-c",
      `printf 'signed work\\n' > work.txt && git add work.txt && git ${AUTHOR} commit -q -m 'the work'`,
    ]),
    // In the Sandbox: an edit and an untracked file left as they are, then a look.
    edit: command([
      "sh",
      "-c",
      `printf 'not committed\\n' >> work.txt && printf 'untracked\\n' > notes.txt && ${LOOK}`,
    ]),
    look: command(["sh", "-c", LOOK]),
    // In the Sandbox: the pushed commit rewritten.
    amend: command(["sh", "-c", `git ${AUTHOR} commit -q --amend -m 'the work, reworded'`]),
    // In the Workspace's Effector.
    publish: push({ sign: true }),
  },
}).createMachine({
  id: "pushed",
  context: ({ input }) => input,
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" }, noop: ".settled" },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({ path: `/work/app/pushed-${context.marker}`, branch: `pushed-${context.marker}` }),
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "committing" }, { target: "notCut" }],
      },
    },
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    committing: {
      invoke: {
        src: "commit",
        input: ({ context }) => ({ worktree: `/work/app/pushed-${context.marker}` }),
        onDone: [{ guard: ({ context }) => context.mode === "signed", target: "editing" }, { target: "publishing" }],
      },
    },
    editing: {
      invoke: {
        src: "edit",
        input: ({ context }) => ({ worktree: `/work/app/pushed-${context.marker}` }),
        onDone: { target: "holding", actions: assign({ before: ({ event }) => event.output }) },
      },
    },
    holding: { invoke: { src: "gate", id: "hold" }, on: { go: "publishing" } },
    publishing: {
      invoke: {
        src: "publish",
        input: ({ context }) => ({ worktree: `/work/app/pushed-${context.marker}` }),
        onDone: [
          {
            guard: ({ context }) => context.mode === "signed",
            target: "looking",
            actions: assign({ first: ({ event }) => event.output }),
          },
          { target: "amending", actions: assign({ first: ({ event }) => event.output }) },
        ],
      },
    },
    looking: {
      invoke: {
        src: "look",
        input: ({ context }) => ({ worktree: `/work/app/pushed-${context.marker}` }),
        onDone: { target: "settled", actions: assign({ after: ({ event }) => event.output }) },
      },
    },
    amending: {
      invoke: {
        src: "amend",
        input: ({ context }) => ({ worktree: `/work/app/pushed-${context.marker}` }),
        onDone: "republishing",
      },
    },
    republishing: {
      invoke: {
        src: "publish",
        input: ({ context }) => ({ worktree: `/work/app/pushed-${context.marker}` }),
        onDone: { target: "settled", actions: assign({ second: ({ event }) => event.output }) },
      },
    },
    settled: { type: "final" },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
  output: ({ context }: { context: BodyContext }) => ({
    first: context.first ?? null,
    second: context.second ?? null,
    before: context.before ?? null,
    after: context.after ?? null,
  }),
});

export const machine = workspace(body, {
  input: door,
  repos: { app: REMOTE },
  effector: { image: import.meta.resolve("../images/effector") },
});
