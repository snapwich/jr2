// A Workspace with Docker access (ADR-0085): its Agent's programs reach the Docker daemon of the
// Sandbox, root in the guest, on Docker's own socket. The body is `_dockered.ts`.

import { workspace } from "@jr2/orchestrator";
import { body } from "./_dockered.ts";

export const machine = workspace(body, {
  image: import.meta.resolve("../images/dockercli"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
  docker: true,
});
