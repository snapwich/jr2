import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    // The credential that the cluster uses to clone and push over ssh: the key in the Secret jr2-git-ssh.
    credentials: [{ match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } }],
  },
  // The model key. jr2 up gives it only to the Custodian, for each Harness whose Agents use Anthropic.
  secrets: [{ name: "ANTHROPIC_API_KEY", value: process.env.ANTHROPIC_API_KEY }],
});
