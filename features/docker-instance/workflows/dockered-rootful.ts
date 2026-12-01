// A Workspace with rootful Docker access (ADR-0085): the daemon runs as root in the Sandbox's kernel,
// which only this name gives, and `jr2 up` warns at each converge of what its Workspace code can do.
// The body is `_dockered.ts`.

import { workspace } from "@jr2/orchestrator";
import { body } from "./_dockered.ts";

export const machine = workspace(body, {
  image: import.meta.resolve("../images/dockercli"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
  docker: "rootful",
});
