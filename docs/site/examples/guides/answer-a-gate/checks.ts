// workflows/checks.ts: a run that waits until the checks of one commit on GitHub end. A person does
// not answer this Gate. Its look reads the checks with a Query, and gives the answer.
import { assign } from "xstate";
import { z } from "zod";
import type {} from "@jr2/orchestrator/hooks/github";
import {
  bearer,
  defineEvent,
  fail,
  gate,
  http,
  jr2Setup,
  query,
  relook,
  retry,
  returnedOf,
  secret,
} from "@jr2/orchestrator";

const checksPassed = defineEvent({
  name: "checks_passed",
  description: "Each check of the commit passed.",
  input: z.object({}),
});
const checksFailed = defineEvent({
  name: "checks_failed",
  description: "One check of the commit or more failed.",
  input: z.object({ failed: z.array(z.string()) }),
});

// The run input. It is also the meta of the Gate, and the input of the Query.
const commit = z.object({
  owner: z.string(),
  repo: z.string(),
  sha: z.string().describe("The full commit id of the head of the pull request."),
  checks: z.array(z.string()).min(1).describe("The names of the checks that must pass."),
});
type Commit = z.infer<typeof commit>;

// #region query
// One page of the check runs of a commit.
const checkRuns = http({
  method: "GET",
  url: "https://api.github.com",
  auth: bearer(secret("github-token")),
  headers: { accept: "application/vnd.github+json" },
  idempotent: true,
  input: z.object({ owner: z.string(), repo: z.string(), sha: z.string(), page: z.number().int() }),
  request: ({ owner, repo, sha, page }) => ({
    path: ["repos", owner, repo, "commits", sha, "check-runs"],
    query: { per_page: "100", page: String(page) },
  }),
  output: z.object({ check_runs: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })) }),
});

const readChecks = query(
  async (calls, { owner, repo, sha, checks }) => {
    const ended = new Map<string, string>();
    for (let page = 1, more = true; more; page++) {
      const input = { owner, repo, sha, page };
      const { value } = await retry(() => calls.checkRuns(input));
      for (const run of value.check_runs) if (run.conclusion !== null) ended.set(run.name, run.conclusion);
      more = value.check_runs.length === 100;
    }
    const good = ["success", "neutral", "skipped"];
    return {
      open: checks.filter((name) => !ended.has(name)),
      failed: checks.filter((name) => ended.has(name) && !good.includes(ended.get(name)!)),
    };
  },
  {
    input: commit,
    output: z.object({ open: z.array(z.string()), failed: z.array(z.string()) }),
    uses: { checkRuns },
    timeout: "2m",
  },
);
// #endregion query

// #region gate
const checks = gate({
  meta: commit,
  delivers: [checksPassed, checksFailed],
  hooks: {
    github: {
      // One suite of the commit ended. That does not tell if each check passed, so the look reads now.
      "check_suite.completed": ({ payload, meta }) =>
        payload.check_suite.head_sha === meta.sha ? relook() : undefined,
    },
  },
  look: {
    read: readChecks,
    input: (meta) => meta,
    // The Hook makes the look read when something changed. This read is for a delivery that was lost.
    every: "1h",
    until: (output) => {
      const read = returnedOf(output);
      // The Query did not return a value: the read failed, and the look reads again.
      if (read === undefined) return undefined;
      if (read.failed.length > 0) return { type: "checks_failed", failed: read.failed };
      return read.open.length === 0 ? { type: "checks_passed" } : undefined;
    },
  },
});
// #endregion gate

export const machine = jr2Setup({
  types: {} as { context: Commit & { failed: string[] }; input: Commit },
  events: [checksPassed, checksFailed],
  actors: { checks, fail: fail() },
}).createMachine({
  id: "checks",
  input: commit,
  context: ({ input }) => ({ ...input, failed: [] }),
  initial: "waiting",
  states: {
    waiting: {
      invoke: {
        src: "checks",
        input: ({ context: { owner, repo, sha, checks } }) => ({ meta: { owner, repo, sha, checks } }),
      },
      on: {
        checks_passed: "passed",
        checks_failed: { target: "failed", actions: assign({ failed: ({ event }) => event.failed }) },
      },
    },
    passed: { type: "final" },
    // Not a final state: the run ends `failed`, with the names of the checks.
    failed: {
      invoke: {
        src: "fail",
        input: ({ context }) => ({ reason: `the commit has failed checks: ${context.failed.join(", ")}` }),
      },
    },
  },
});
