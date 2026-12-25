// A Workspace with Docker access whose daemon has a share of the Size (ADR-0085, ADR-0060): the
// daemon's container gets its own memory limit, and the container of the Sandbox Image the rest.
// The body is `_dockered.ts`.

import { workspace } from "@jr2/orchestrator";
import { body } from "./_dockered.ts";

export const machine = workspace(body, {
  image: import.meta.resolve("../images/dockercli"),
  repos: { app: { url: "http://seed.jr2-e2e-seed.svc.cluster.local/app.git", ref: "main" } },
  docker: { enabled: true, resources: { limits: { memory: "512Mi" } } },
});
