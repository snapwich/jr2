import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    // The token that docs-fix pushes with. The Effector of the Custodian holds it, and the push needs no entry.
    credentials: [{ match: "github.com/you/", token: "GITHUB_TOKEN" }],
  },
  secrets: [{ name: "GITHUB_TOKEN", value: process.env.GITHUB_TOKEN }],
  // The Egress list of each Sandbox whose workspace() states no egress of its own.
  egress: [
    // The npm registry, on ports 443 and 80.
    "registry.npmjs.org",
    // ssh to GitHub. ssh sends no name, so the entry is an exact name with its port.
    "github.com:22",
    // PyPI as an Intercepted host: the Custodian ends its TLS and reads each request.
    { host: "pypi.org", intercept: true },
  ],
});
