import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    credentials: [
      // Your repositories on GitHub. Over https://, the cluster uses the token GITHUB_TOKEN of secrets, below.
      // Over ssh, it uses the deploy key in the Secret github-deploy-key.
      {
        match: "github.com/<you>/",
        token: "GITHUB_TOKEN",
        sshKey: { secretRef: { name: "github-deploy-key" } },
      },
      // The repositories of your team on a GitLab server, over ssh only.
      { match: "gitlab.example.com/team/", sshKey: { secretRef: { name: "gitlab-deploy-key" } } },
      // Public repositories that a run can name. No credential: the cluster clones them anonymously.
      { match: "github.com/snapwich/" },
    ],
  },
  // The value of the token, from .env.
  secrets: [{ name: "GITHUB_TOKEN", value: process.env.GITHUB_TOKEN }],
});
