// The kind tier's workflow of what a Command pod holds (ADR-0067, ADR-0068), with no Agent: a commit
// that is pinned, files of the Worktree, or a text with a secret. The body's output has the output of
// each Effect that a step reads, and the wrapper forwards it.
//
//   pinned  the Sandbox commits report.txt, then commits a change of it, and then leaves an edit and a
//           new file uncommitted. A command with `pin: true` and no secret runs on the first commit. It
//           then waits for a file that the step makes, so the step reads its Command pod while it is
//           live
//   files   the Sandbox builds a file, and a command with a `from` file runs on it, with the sha256 that
//           the author expects. Then the Sandbox changes the file, and the same command cannot start
//   upload  the same with an `http` whose body is the file: it is sent, and then it is refused
//   text    a command with `worktree: false`, a secret in `secrets` and the same secret in the text of a
//           file: it starts in an empty folder, and its file holds the value
//
// The commands of the setup run in the Sandbox, as the Agent's programs do. One that does not pass
// fails the run with its own reason, so it is never a later step that seems wrong.
//
// The expected sha256 is made here, from the text that the author approved, and never in the Sandbox:
// one that the Sandbox makes is the Sandbox's word (ADR-0068).

import { createHash } from "node:crypto";
import { z } from "zod";
import { assign } from "xstate";
import {
  arg,
  command,
  defineEvent,
  fail,
  faultOf,
  file,
  fileAt,
  http,
  isReady,
  jr2Setup,
  passed,
  secret,
  text,
  workspace,
  worktree,
  type HostInjectedInput,
  type Workspaced,
} from "@jr2/orchestrator";

/** The seed Repo (`lib/seed.ts`), bound as every kind workflow binds it. */
const SEED = { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" };
const ECHO = "http://echo.jr2-e2e-seed.svc.cluster.local";

const door = z.object({
  mode: z.enum(["pinned", "files", "upload", "text"]),
  marker: z.string().regex(/^m-[a-z0-9]+$/),
});
type BodyInput = Workspaced<HostInjectedInput & z.infer<typeof door>, "app">;
type BodyContext = BodyInput & { why?: string; sha?: string; first?: unknown; second?: unknown };

const unused = defineEvent({ name: "noop", input: z.object({}) });
const token = secret("echo-token");
const GIT = "git -c 'user.name=jr2 e2e' -c user.email=e2e@jr2.test";
const APPROVED = "the approved report";
const EXPECTED = createHash("sha256").update(`${APPROVED}\n`).digest("hex");
const sendInput = z.object({ marker: z.string(), sha256: z.string() });

const at = ({ context }: { context: BodyContext }) => ({ worktree: `/work/app/carried-${context.marker}` as const });
const checked = ({ context }: { context: BodyContext }) => ({ ...at({ context }), sha256: EXPECTED });
const sent = ({ context }: { context: BodyContext }) => ({ ...checked({ context }), marker: context.marker });

const body = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput; output: unknown },
  events: [unused],
  actors: {
    cut: worktree(),
    fail: fail(),
    commit: command([
      "sh",
      "-c",
      `echo '${APPROVED}' > report.txt && git add report.txt && ${GIT} commit -q -m approved && git rev-parse HEAD`,
    ]),
    moveOn: command([
      "sh",
      "-c",
      `echo later > report.txt && ${GIT} commit -q -a -m later && echo edited > report.txt && echo new > untracked.txt`,
    ]),
    pinned: command(
      [
        "sh",
        "-c",
        'echo "head=$(git rev-parse HEAD)"; echo "status=[$(git status --porcelain)]"; ' +
          'echo "untracked=[$(ls untracked.txt 2>/dev/null)]"; cat report.txt; ' +
          "until [ -e /work/jr2-e2e-go ]; do sleep 0.2; done",
      ],
      { pin: true, timeout: "5m" },
    ),
    // A built file: it is in no commit.
    build: command(["sh", "-c", `mkdir -p dist && echo '${APPROVED}' > dist/report.txt`]),
    change: command(["sh", "-c", "echo 'changed after the hash was taken' > dist/report.txt"]),
    read: command(["sh", "-c", 'echo "the program ran"; ls -A; cat "$1"', "sh", fileAt("out/report.txt")], {
      files: [{ to: "out/report.txt", from: "dist/report.txt", sha256: arg("sha256") }],
    }),
    send: http({
      method: "PUT",
      url: `${ECHO}/upload`,
      input: sendInput,
      body: file<typeof sendInput>("dist/report.txt", {
        segments: ({ marker }) => [marker],
        contentType: "text/plain",
        sha256: ({ sha256 }) => sha256,
      }),
    }),
    // The sha256 of the file is no goal of the scrub, so the step can compare it with the one of the value.
    fill: command(
      [
        "sh",
        "-c",
        'echo "start=[$(ls -A)]"; echo "env=$TOKEN"; cat "$1"; sha256sum < "$1" | cut -d" " -f1',
        "sh",
        fileAt(".npmrc"),
      ],
      { secrets: { TOKEN: token }, worktree: false, files: [{ to: ".npmrc", text: text`_authToken=${token}\n` }] },
    ),
  },
}).createMachine({
  id: "carried",
  context: ({ input }) => input,
  initial: "choosing",
  on: { "workspace.lost": { target: ".lost" }, noop: ".settled" },
  states: {
    choosing: {
      always: [{ guard: ({ context }) => context.mode === "text", target: "filling" }, { target: "cutting" }],
    },
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({
          path: `/work/app/carried-${context.marker}`,
          branch: `carried-${context.marker}`,
        }),
        onDone: [
          { guard: ({ event, context }) => isReady(event.output) && context.mode === "pinned", target: "committing" },
          { guard: ({ event }) => isReady(event.output), target: "building" },
          { target: "notSetUp", actions: assign({ why: ({ event }) => JSON.stringify(event.output) }) },
        ],
      },
    },
    committing: {
      invoke: {
        src: "commit",
        input: at,
        onDone: [
          {
            guard: ({ event }) => passed(event.output),
            target: "movingOn",
            actions: assign({ sha: ({ event }) => ("stdout" in event.output ? event.output.stdout.trim() : "") }),
          },
          { target: "notSetUp", actions: assign({ why: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    movingOn: {
      invoke: {
        src: "moveOn",
        input: at,
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "pinned" },
          { target: "notSetUp", actions: assign({ why: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    pinned: {
      invoke: {
        src: "pinned",
        input: ({ context }) => ({ ...at({ context }), sha: context.sha ?? "" }),
        onDone: { target: "settled", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    building: {
      invoke: {
        src: "build",
        input: at,
        onDone: [
          { guard: ({ event, context }) => passed(event.output) && context.mode === "files", target: "reading" },
          { guard: ({ event }) => passed(event.output), target: "sending" },
          { target: "notSetUp", actions: assign({ why: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    reading: {
      invoke: {
        src: "read",
        input: checked,
        onDone: { target: "changing", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    sending: {
      invoke: {
        src: "send",
        input: sent,
        onDone: { target: "changing", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    changing: {
      invoke: {
        src: "change",
        input: at,
        onDone: [
          { guard: ({ event, context }) => passed(event.output) && context.mode === "files", target: "readingAgain" },
          { guard: ({ event }) => passed(event.output), target: "sendingAgain" },
          { target: "notSetUp", actions: assign({ why: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    readingAgain: {
      invoke: {
        src: "read",
        input: checked,
        onDone: { target: "settled", actions: assign({ second: ({ event }) => event.output }) },
      },
    },
    sendingAgain: {
      invoke: {
        src: "send",
        input: sent,
        onDone: { target: "settled", actions: assign({ second: ({ event }) => event.output }) },
      },
    },
    filling: {
      invoke: {
        src: "fill",
        onDone: { target: "settled", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    settled: { type: "final" },
    notSetUp: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: `the setup did not pass: ${context.why}` }) },
    },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
  output: ({ context }: { context: BodyContext }) => ({
    sha: context.sha,
    first: context.first,
    second: context.second,
  }),
});

export const machine = workspace(body, { input: door, repos: { app: SEED } });
