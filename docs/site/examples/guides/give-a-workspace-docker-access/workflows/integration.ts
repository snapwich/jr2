import { z } from "zod";
import { command, fail, isReady, jr2Setup, workspace, worktree, type Workspaced } from "@jr2/orchestrator";

const runInput = z.object({ branch: z.string() });
type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;

// The Worktree that the tests run in.
const testTree = (context: BodyInput) => `${context.workspace.repos.app}/test` as const;

// compose.yaml in the Repo starts the database that the tests use. The daemon of the Sandbox listens
// on /var/run/docker.sock, where docker looks for it, so docker finds it with no setting.
const script = `
npm ci
docker compose up --detach --wait
npm run test:integration
status=$?
docker compose down
exit $status
`;

const body = jr2Setup({
  types: {} as { input: BodyInput; context: BodyInput },
  actors: {
    cut: worktree(),
    integration: command(["sh", "-c", script], { timeout: "30m" }),
    fail: fail(),
  },
}).createMachine({
  id: "integration",
  context: ({ input }) => input,
  on: { "workspace.lost": ".lost" },
  initial: "cutting",
  states: {
    cutting: {
      invoke: {
        src: "cut",
        input: ({ context }) => ({ path: testTree(context), branch: context.branch }),
        onDone: [{ guard: ({ event }) => isReady(event.output), target: "testing" }, { target: "notCut" }],
      },
    },
    testing: {
      invoke: {
        src: "integration",
        input: ({ context }) => ({ worktree: testTree(context) }),
        onDone: [
          {
            guard: ({ event }) => event.output.outcome === "exited" && event.output.code === 0,
            target: "passed",
          },
          { target: "failed" },
        ],
      },
    },
    passed: { type: "final" },
    // Not final states: each one fails the run, and the run ends `failed`.
    failed: { invoke: { src: "fail", input: { reason: "the integration tests did not pass" } } },
    notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
    lost: { invoke: { src: "fail", input: { reason: "the Sandbox was lost" } } },
  },
});

export const machine = workspace(body, {
  input: runInput,
  repos: { app: "https://github.com/you/app.git" },
  // The Sandbox Image in the folder beside this file. It has the docker CLI.
  image: import.meta.resolve("./docker-cli"),
  // A Docker daemon in the Sandbox, root in its kernel.
  docker: true,
  // The daemon and its containers use the Size of the Sandbox.
  resources: { limits: { memory: "4Gi", cpu: "2" } },
  // Each name of each registry that a pull uses, and the npm registry for npm ci.
  egress: ["registry-1.docker.io", "auth.docker.io", "production.cloudfront.docker.com", "registry.npmjs.org"],
});
