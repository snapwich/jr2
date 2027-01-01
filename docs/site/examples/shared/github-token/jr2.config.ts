import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    // Over https://, the cluster clones and pushes with the token GITHUB_TOKEN of secrets, below.
    credentials: [{ match: "*", token: "GITHUB_TOKEN", sshKey: { secretRef: { name: "jr2-git-ssh" } } }],
  },
  // The value of the token, from .env.
  secrets: [{ name: "GITHUB_TOKEN", value: process.env.GITHUB_TOKEN }],
});
