// The guest harness in a real Sandbox (ADR-0086): one Turn of the Claude Code Agent, in a Sandbox
// Image that holds `claude` 2.1.346 (`images/claude-code`). The REAL `claude` runs there, the
// Harness drives it over the guest agent's stream from the Custodian, and `proxy` serves its model at
// `model.jr2.internal` with a token of the Turn. The model is the scripted Anthropic Messages model
// (`features/steps/fake-anthropic.ts`): the only fake (ADR-0038). See `_guest.ts`.

import { workspace } from "@jr2/orchestrator";
import { guestBody } from "./_guest.ts";

export const machine = workspace(guestBody, {
  image: import.meta.resolve("../images/claude-code"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
});
