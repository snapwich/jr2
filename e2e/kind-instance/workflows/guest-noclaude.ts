// A guest harness whose Sandbox Image has no `claude` (ADR-0086): the Claude Code Agent on the
// tier's default Sandbox Image (`images/default`), which does not hold the program. The first Turn
// checks `claude --version` through the guest agent before it makes a token or asks the model, so the
// Turn fails with the text that names the range, and the body fails the run with it. See
// `_guest.ts`.

import { workspace } from "@jr2/orchestrator";
import { guestBody } from "./_guest.ts";

export const machine = workspace(guestBody, {
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
