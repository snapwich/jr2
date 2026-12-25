// A user context that an Agent's program makes (ADR-0062): this Workspace's Sandbox Image has a
// `USER` and no `~/.pi/agent` (`images/user-home`). The command, as each of the Agent's programs,
// makes that folder with a context file in it, in the user's own writable HOME, before the reader's
// first Turn. The Harness reads the folder as it is in HOME, so the reader's prompt has the file,
// first. See `_contexted.ts`.

import { workspace } from "@jr2/orchestrator";
import { contextedBody } from "./_contexted.ts";

const SEED = [
  "printf '%s\\n' 'CTX-WORKTREE-RULE' > CLAUDE.md",
  'mkdir -p "$HOME/.pi/agent"',
  "printf '%s\\n' 'CTX-MADE-RULE' > \"$HOME/.pi/agent/AGENTS.md\"",
].join("\n");

export const machine = workspace(contextedBody(SEED), {
  image: import.meta.resolve("../images/user-home"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
