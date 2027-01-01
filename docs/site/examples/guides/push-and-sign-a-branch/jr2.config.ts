import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    credentials: [
      // Your Repos. The token clones and pushes. The key in the Secret jr2-git-sign signs the commits.
      {
        match: "github.com/<you>/",
        token: "GITHUB_TOKEN",
        sign: { sshKey: { secretRef: { name: "jr2-git-sign" } }, name: "<your name>", email: "<your email>" },
      },
      // The entry that jr2 init writes, for each other Repo.
      { match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } },
    ],
  },
  // The value of the token, from .env.
  secrets: [{ name: "GITHUB_TOKEN", value: process.env.GITHUB_TOKEN }],
});
