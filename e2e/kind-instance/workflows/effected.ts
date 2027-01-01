// The kind tier's EFFECTOR workflow (ADR-0067, ADR-0068): Effects of a Workspace that run outside
// its Sandbox, with no Agent. The body's final output IS the Effect's output, and the wrapper
// forwards it, so a scenario reads what the Machine routed on.
//
//   file-body an `http` whose body is a file the body wrote and committed in the Worktree
//             (`body: file(...)`, ADR-0067), PUT to the echo with `bearer(secret("echo-bearer"))`:
//             the Effector of the Workspace's Custodian reads the file through the Sandbox's guest
//             agent and sends it with the bearer's value, which it holds (ADR-0068). The body first
//             waits on its `hold` Gate, so the step reads the pods while they are live
//   env       a credentialed command that prints its secret from env and from `.path`, then the
//             files of the commit it runs against: the output names the secret and holds no form of it
//   dirty     the body leaves an edit uncommitted, then the same command: the answer is `dirty`, and
//             the command saw the commit, not the edit
//   key       a credentialed command whose argv runs a committed script — the Agent's code — that
//             reads the Effector's key from a child of its child, at the path where the Effector
//             holds it. The command runs in a Command pod, which holds no key of jr2's, so the read
//             finds no file and the answer carries no key (ADR-0068). Then the body runs the `stop`
//             mode's command and Gates, so the step reads the Effector's key and a live Command pod
//   prints    a credentialed command that prints a line, its secret in two writes and in base64, waits for a file that the
//             step makes in its Command pod, and prints one more line: the step reads the run's feed while the command runs
//   silent    a credentialed command with `tail: 0` that writes its secret in a form that no scrub finds, waits as the
//             one of `prints` does, and writes one more line: no line of it is on the run's feed or in the output
//   stop      a credentialed command that sleeps, beside a `cut` Gate: the step's answer exits the
//             state, the Orchestrator sends the Effector a DELETE, and the Command pod's guest agent
//             ends the command's process group (ADR-0067, ADR-0068). The body then waits on its
//             `after` Gate, so the step reads the Command pod while the Workspace is live
//
// The echo is the suite's (`lib/seed.ts`). The commands name `echo-token`, whose value each
// Command pod of this Workspace holds and the Effector of its Custodian holds to scrub it (and the
// `called` workflow's in the Instance Effector); the http names `echo-bearer`, whose value that
// Effector holds. The setup commands run in the Sandbox's `sandbox` container, through its guest
// agent, as the Agent's programs do.

import { z } from "zod";
import { assign } from "xstate";
import {
  bearer,
  command,
  defineEvent,
  fail,
  faultOf,
  file,
  http,
  jr2Setup,
  passed,
  secret,
  workspace,
  type HostInjectedInput,
  type Workspaced,
  isReady,
  worktree,
} from "@jr2/orchestrator";
/** The seed Repo (`lib/seed.ts`), bound as every kind workflow binds it. */
const SEED = { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" };

const ECHO = "http://echo.jr2-e2e-seed.svc.cluster.local";

const door = z.object({
  mode: z.enum(["file-body", "env", "dirty", "key", "stop", "prints", "silent"]),
  marker: z.string().regex(/^m-[a-z0-9]+$/),
});
type Door = z.infer<typeof door>;
type BodyInput = Workspaced<HostInjectedInput & Door, "app">;
type BodyContext = BodyInput & { cutOutput?: string; why?: string; output?: unknown };

const unused = defineEvent({ name: "noop", input: z.object({}) });
const go = defineEvent({ name: "go", input: z.object({}) });
const token = secret("echo-token");
const sendInput = z.object({ marker: z.string() });
const GIT = ["-c", "'user.name=jr2 e2e'", "-c", "user.email=e2e@jr2.test"];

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
      `printf 'report of the run\\n' > report.txt && printf 'sh -c "cat /var/run/jr2/keys/effector.key"\\n' > leak.sh && ` +
        `git add report.txt leak.sh && git ${GIT.join(" ")} commit -q -m report`,
    ]),
    // In the Sandbox: an edit left uncommitted.
    edit: command(["sh", "-c", "printf 'edited, not committed\\n' > report.txt"]),
    // In the Effector of the Workspace's Custodian: its body is a Worktree file, which places it there (ADR-0067).
    send: http({
      method: "PUT",
      url: `${ECHO}/file-body`,
      auth: bearer(secret("echo-bearer")),
      input: sendInput,
      body: file<typeof sendInput>("report.txt", { segments: ({ marker }) => [marker], contentType: "text/plain" }),
    }),
    reveal: command(["sh", "-c", 'echo "env=$TOKEN"; echo "file=$(cat "$TOKEN_FILE")"; cat report.txt'], {
      secrets: { TOKEN: token, TOKEN_FILE: token.path },
    }),
    // The two writes of the secret are more than one part of the stream apart (ADR-0068).
    print: command(
      [
        "sh",
        "-c",
        `echo "waits for the go"; printf %.12s "$TOKEN"; sleep 1; printf '%s\\n' "\${TOKEN#????????????}"; ` +
          `printf %s "$TOKEN" | base64; until [ -e /work/jr2-e2e-go ]; do sleep 0.2; done; echo "has the go"`,
      ],
      { secrets: { TOKEN: token } },
    ),
    // Each letter and digit of the secret goes to the next one. The file says that it wrote it.
    silent: command(
      [
        "sh",
        "-c",
        `echo "a line of stdout"; printf %s "$TOKEN" | tr 'a-z0-9' 'b-za1-90'; printf %s "$TOKEN" | tr 'a-z0-9' 'b-za1-90' >&2; ` +
          `: > /work/jr2-e2e-wrote; until [ -e /work/jr2-e2e-go ]; do sleep 0.2; done; echo "a last line"; exit 3`,
      ],
      { secrets: { TOKEN: token }, tail: 0 },
    ),
    // The author's argv runs the Agent's committed script.
    leak: command(["sh", "leak.sh"], { secrets: { TOKEN: token } }),
    // A credentialed command that runs until its state exits: `sleep 7213` is what the step looks
    // for among the processes of its Command pod.
    linger: command(["sleep", "7213"], { secrets: { TOKEN: token } }),
  },
}).createMachine({
  id: "effected",
  context: ({ input }) => input,
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" }, noop: ".settled" },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({
          path: `/work/app/effected-${context.marker}`,
          branch: `effected-${context.marker}`,
        }),
        onDone: [
          { guard: ({ event }) => isReady(event.output), target: "committing" },
          { target: "notCut", actions: assign({ cutOutput: ({ event }) => JSON.stringify(event.output) }) },
        ],
      },
    },
    notCut: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: `the Worktree was not cut: ${context.cutOutput}` }) },
    },
    // A setup command that did not pass ends the run with its own reason, so it is never a later
    // step that seems wrong.
    notSetUp: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: `the setup did not pass: ${context.why}` }) },
    },
    committing: {
      invoke: {
        src: "commit",
        input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}` }),
        onDone: [
          {
            guard: ({ event }) => !passed(event.output),
            target: "notSetUp",
            actions: assign({ why: ({ event }) => faultOf(event.output) }),
          },
          { guard: ({ context }) => context.mode === "env", target: "revealing" },
          { guard: ({ context }) => context.mode === "dirty", target: "editing" },
          { guard: ({ context }) => context.mode === "key", target: "leaking" },
          { guard: ({ context }) => context.mode === "stop", target: "lingering" },
          { guard: ({ context }) => context.mode === "prints", target: "printing" },
          { guard: ({ context }) => context.mode === "silent", target: "silent" },
          { target: "holding" },
        ],
      },
    },
    editing: {
      invoke: {
        src: "edit",
        input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}` }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "revealing" },
          { target: "notSetUp", actions: assign({ why: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    revealing: {
      invoke: {
        src: "reveal",
        input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}` }),
        onDone: { target: "settled", actions: assign({ output: ({ event }) => event.output }) },
      },
    },
    printing: {
      invoke: {
        src: "print",
        input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}` }),
        onDone: { target: "settled", actions: assign({ output: ({ event }) => event.output }) },
      },
    },
    silent: {
      invoke: {
        src: "silent",
        input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}` }),
        onDone: { target: "settled", actions: assign({ output: ({ event }) => event.output }) },
      },
    },
    leaking: {
      invoke: {
        src: "leak",
        input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}` }),
        onDone: { target: "lingering", actions: assign({ output: ({ event }) => event.output }) },
      },
    },
    // The Gate's answer exits the state while the command runs: its stop (ADR-0067).
    lingering: {
      invoke: [
        {
          src: "linger",
          input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}` }),
          onDone: "after",
        },
        { src: "gate", id: "cut" },
      ],
      on: { go: "after" },
    },
    after: { invoke: { src: "gate", id: "after" }, on: { go: "settled" } },
    holding: { invoke: { src: "gate", id: "hold" }, on: { go: "sending" } },
    sending: {
      invoke: {
        src: "send",
        input: ({ context }) => ({ worktree: `/work/app/effected-${context.marker}`, marker: context.marker }),
        onDone: { target: "settled", actions: assign({ output: ({ event }) => event.output }) },
      },
    },
    settled: { type: "final" },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
  output: ({ context }: { context: BodyContext }) => context.output ?? { outcome: "none" },
});

export const machine = workspace(body, {
  input: door,
  repos: { app: SEED },
});
