import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    credentials: [{ match: "github.com/<you>/", token: "GITHUB_TOKEN" }],
  },
  // The value of the token: the key "token" of the Secret "github" in the namespace of the Instance.
  secrets: [{ name: "GITHUB_TOKEN", valueFrom: { secretKeyRef: { name: "github", key: "token" } } }],
});
