// The kind tier's workflow of a Script (ADR-0090), with no Agent: the logic of the Workflow is a function here, and each
// program that it starts runs in the Sandbox, or for a pinned Script in a Command pod. The body's output has the output of
// each Script, and the wrapper forwards it.
//
//   live     a Script runs two programs and reads a file that the second one wrote. That program waits for a file that the
//            step makes, so the step reads the script pod while it is live. The next state uses the value
//   fails    a Script takes the exit code of one program as data and catches the error of another. The next Script throws,
//            and the Machine routes on it
//   pinned   a Script commits a file, moves the branch on and leaves the Worktree dirty. A Script with `pin: true` then
//            verifies the first commit, and the body stays open on its `after` Gate
//   exits    a Script whose program runs until the state exits: the `cut` Gate of the step ends the state, and the body
//            stays open on its `after` Gate
//   restart  each run of the function and each start of its program leaves a mark in the Worktree
//   prints   a Script whose program writes a red line, waits, and writes a second line with no end. `jr2 watch --output`
//            prints them
//   large    the outputs in flight of a Script have the 32 MiB that ADR-0090 permits, again and again
//
// A program that waits does so for `/work/jr2-e2e-go`, in the Sandbox or in the Command pod.

import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { hostname, release, tmpdir } from "node:os";
import { join } from "node:path";
import {
  arg,
  command,
  defineEvent,
  fail,
  isReady,
  jr2Setup,
  ProgramError,
  returnedOf,
  script,
  workspace,
  worktree,
  type HostInjectedInput,
  type Shell,
  type Workspaced,
} from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";

/** The seed Repo (`e2e/lib/seed.ts`), bound as every kind workflow binds it. */
const SEED = { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" };

const door = z.object({
  mode: z.enum(["live", "fails", "pinned", "exits", "restart", "large", "prints"]),
  marker: z.string().regex(/^m-[a-z0-9]+$/),
});
type BodyInput = Workspaced<HostInjectedInput & z.infer<typeof door>, "app">;
type BodyContext = BodyInput & { why?: string; sha?: string; pod?: string; first?: unknown; second?: unknown };

const unused = defineEvent({ name: "noop", input: z.object({}) });
const go = defineEvent({ name: "go", input: z.object({}) });

const UNTIL_GO = "until [ -e /work/jr2-e2e-go ]; do sleep 0.2; done";
const APPROVED = "the approved report\n";

/** The machine where the programs of `$` run. */
const nameOf = async ($: Shell): Promise<string> => (await $`uname -n`).stdout.trim();
/** The pod of this function, by what it is itself. */
const own = () => ({ pod: hostname(), kernel: release() });

const probe = script(
  async ($, { marker }) => {
    const sandbox = await nameOf($);
    await $`sh -c ${`mkdir -p built && echo "$1" > built/report.txt && ${UNTIL_GO}`} sh ${`report of ${marker}`}`;
    const report = await $.read("built/report.txt");
    // The one folder that the function can write in its own pod.
    const kept = join(await mkdtemp(join(tmpdir(), "own-")), "kept.txt");
    await writeFile(kept, "written in the script pod");
    $.log(`read ${report.length} characters`);
    return { ...own(), sandbox, cwd: $.cwd, report, kept: await readFile(kept, "utf8") };
  },
  {
    input: z.object({ marker: z.string() }),
    output: z.object({
      pod: z.string(),
      kernel: z.string(),
      sandbox: z.string(),
      cwd: z.string(),
      report: z.string(),
      kept: z.string(),
    }),
  },
);

const recovers = script(
  async ($) => {
    const said = await $({ nothrow: true })`sh -c ${"echo out; echo err >&2; exit 3"}`;
    let caught: { code: number | null; stderr: string } | undefined;
    try {
      await $`ls no-such-file`;
    } catch (error) {
      if (!(error instanceof ProgramError)) throw error;
      caught = { code: error.code, stderr: error.stderr };
    }
    return { pod: own().pod, code: said.code, stdout: said.stdout, stderr: said.stderr, caught };
  },
  {
    output: z.object({
      pod: z.string(),
      code: z.number().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      caught: z.object({ code: z.number().nullable(), stderr: z.string() }).optional(),
    }),
  },
);

const refuses = script(
  async ($) => {
    const { stdout } = await $`git log --oneline`;
    if (stdout.split("\n").length < 1000) throw new Error(`too few commits, says ${own().pod}`);
    return true;
  },
  { output: z.boolean() },
);

const prepare = script(
  async ($) => {
    await $.write("report.txt", APPROVED);
    await $`git add report.txt`;
    await $`git commit -q -m ${"the approved commit"}`;
    const sha = (await $`git rev-parse HEAD`).stdout.trim();
    await $.write("report.txt", "later\n");
    await $`git commit -q -a -m ${"a later commit"}`;
    await $.write("report.txt", "edited\n");
    await $.write("untracked.txt", "new\n");
    return { sha, pod: own().pod };
  },
  { output: z.object({ sha: z.string(), pod: z.string() }) },
);

const verify = script(
  async ($, { sha }) => {
    const head = (await $`git rev-parse HEAD`).stdout.trim();
    const status = (await $`git status --porcelain`).stdout;
    const report = await $.read("report.txt");
    const untracked = await $.exists("untracked.txt");
    const outside = await $.read("/etc/hostname").catch((error: { code?: string }) => String(error.code));
    const place = await nameOf($);
    await $`sh -c ${`echo "waits for the go"; ${UNTIL_GO}; echo "has the go"`}`;
    return { ...own(), sha, head, status, report, untracked, outside, place };
  },
  {
    pin: true,
    timeout: "5m",
    output: z.object({
      pod: z.string(),
      kernel: z.string(),
      sha: z.string(),
      head: z.string(),
      status: z.string(),
      report: z.string(),
      untracked: z.boolean(),
      outside: z.string(),
      place: z.string(),
    }),
  },
);

// `sleep 7223` is what the step looks for in the Sandbox: the program, and a child of it.
const lingers = script(
  async ($) => {
    await $`sh -c ${"sleep 7223 & exec sleep 7223"}`;
    return true;
  },
  { output: z.boolean() },
);

const counts = script(
  async ($) => {
    const id = randomBytes(6).toString("hex");
    await $`sh -c ${'echo "$1" >> .jr2-e2e-functions'} sh ${id}`;
    await $`sh -c ${`printf x >> .jr2-e2e-runs; ${UNTIL_GO}`}`;
    return { id, pod: own().pod, functions: await $.read(".jr2-e2e-functions"), runs: await $.read(".jr2-e2e-runs") };
  },
  { output: z.object({ id: z.string(), pod: z.string(), functions: z.string(), runs: z.string() }) },
);

const large = script(
  async ($) => {
    const [mib, times] = [1 << 20, 10];
    const fill = `head -c ${16 * mib} /dev/zero | tr '\\0' a`;
    let characters = 0;
    for (let n = 0; n < times; n++) {
      const both = await $({ maxOutput: "16Mi" })`sh -c ${`${fill}; ${fill} >&2`}`;
      characters += both.stdout.length + both.stderr.length;
    }
    return { mib: characters / mib };
  },
  { output: z.object({ mib: z.number() }) },
);

const prints = script(
  async ($) => {
    await $.write("says.sh", `printf '\\033[31mwaits for the go\\033[0m\\n'; ${UNTIL_GO}; printf 'has the go'`);
    const { stdout } = await $`sh says.sh`;
    $.log(`the program wrote ${stdout.split("\n").length} lines`);
    return true;
  },
  { output: z.boolean() },
);

const at = ({ context }: { context: BodyContext }) => ({ worktree: `/work/app/scripted-${context.marker}` as const });

const body = jr2Setup({
  types: {} as { context: BodyContext; input: BodyInput; output: unknown },
  events: [unused, go],
  actors: {
    cut: worktree(),
    fail: fail(),
    probe,
    recovers,
    refuses,
    prepare,
    verify,
    lingers,
    counts,
    large,
    prints,
    // The next state uses the value of the Script.
    publish: command([
      "sh",
      "-c",
      'echo "published by $1" >> built/report.txt; cat built/report.txt',
      "sh",
      arg("pod"),
    ]),
  },
}).createMachine({
  id: "scripted",
  context: ({ input }) => input,
  initial: "cutting",
  on: { "workspace.lost": { target: ".lost" }, noop: ".settled" },
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({
          path: `/work/app/scripted-${context.marker}`,
          branch: `scripted-${context.marker}`,
        }),
        onDone: [
          { guard: ({ event }) => isReady(event.output), target: "choosing" },
          { target: "notSetUp", actions: assign({ why: ({ event }) => JSON.stringify(event.output) }) },
        ],
      },
    },
    choosing: {
      always: [
        { guard: ({ context }) => context.mode === "live", target: "probing" },
        { guard: ({ context }) => context.mode === "fails", target: "recovering" },
        { guard: ({ context }) => context.mode === "pinned", target: "preparing" },
        { guard: ({ context }) => context.mode === "exits", target: "lingering" },
        { guard: ({ context }) => context.mode === "large", target: "filling" },
        { guard: ({ context }) => context.mode === "prints", target: "printing" },
        { target: "counting" },
      ],
    },
    probing: {
      invoke: {
        src: "probe",
        input: ({ context }) => ({ ...at({ context }), marker: context.marker }),
        onDone: [
          {
            guard: ({ event }) => event.output.outcome === "returned",
            target: "publishing",
            actions: assign({ first: ({ event }) => event.output, pod: ({ event }) => returnedOf(event.output)?.pod }),
          },
          { target: "settled", actions: assign({ first: ({ event }) => event.output }) },
        ],
      },
    },
    publishing: {
      invoke: {
        src: "publish",
        input: ({ context }) => ({ ...at({ context }), pod: context.pod ?? "" }),
        onDone: { target: "settled", actions: assign({ second: ({ event }) => event.output }) },
      },
    },
    recovering: {
      invoke: {
        src: "recovers",
        input: at,
        onDone: { target: "refusing", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    // Only the arm of `threw` ends in `settled`, so a run that ends `done` took it.
    refusing: {
      invoke: {
        src: "refuses",
        input: at,
        onDone: [
          {
            guard: ({ event }) => event.output.outcome === "threw",
            target: "settled",
            actions: assign({ second: ({ event }) => event.output }),
          },
          { target: "notSetUp", actions: assign({ why: ({ event }) => JSON.stringify(event.output) }) },
        ],
      },
    },
    preparing: {
      invoke: {
        src: "prepare",
        input: at,
        onDone: [
          {
            guard: ({ event }) => event.output.outcome === "returned",
            target: "verifying",
            actions: assign({
              first: ({ event }) => event.output,
              sha: ({ event }) => returnedOf(event.output)?.sha,
            }),
          },
          { target: "notSetUp", actions: assign({ why: ({ event }) => JSON.stringify(event.output) }) },
        ],
      },
    },
    verifying: {
      invoke: {
        src: "verify",
        input: ({ context }) => ({ ...at({ context }), sha: context.sha ?? "" }),
        onDone: { target: "after", actions: assign({ second: ({ event }) => event.output }) },
      },
    },
    lingering: {
      invoke: [
        {
          src: "lingers",
          input: at,
          onDone: { target: "settled", actions: assign({ first: ({ event }) => event.output }) },
        },
        { src: "gate", id: "cut" },
      ],
      on: { go: "after" },
    },
    counting: {
      invoke: {
        src: "counts",
        input: at,
        onDone: { target: "settled", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    filling: {
      invoke: {
        src: "large",
        input: at,
        onDone: { target: "settled", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    printing: {
      invoke: {
        src: "prints",
        input: at,
        onDone: { target: "settled", actions: assign({ first: ({ event }) => event.output }) },
      },
    },
    after: { invoke: { src: "gate", id: "after" }, on: { go: "settled" } },
    settled: { type: "final" },
    notSetUp: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: `the setup did not pass: ${context.why}` }) },
    },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
  output: ({ context }: { context: BodyContext }) => ({ first: context.first, second: context.second }),
});

export const machine = workspace(body, { input: door, repos: { app: SEED } });
