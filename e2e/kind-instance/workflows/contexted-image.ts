// The image user's context (ADR-0062): this Workspace's Sandbox Image has `~/.pi/agent`
// (`images/user-context`), with a context file, a skill, a skill that links to `auth.json`, and
// `auth.json`. The Harness reads that folder in the Agents' HOME through the guest agent, and asks
// there only for the names that pi's loaders read. The command writes the Worktree's CLAUDE.md, and
// the reader then starts. See `_contexted.ts`.

import { workspace } from "@jr2/orchestrator";
import { contextedBody } from "./_contexted.ts";

const SEED = "printf '%s\\n' 'CTX-WORKTREE-RULE' > CLAUDE.md";

export const machine = workspace(contextedBody(SEED), {
  image: import.meta.resolve("../images/user-context"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
