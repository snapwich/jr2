import { defineConfig, secret } from "@jr2/orchestrator";
import { github } from "@jr2/orchestrator/hooks/github";

export default defineConfig({
  secrets: [
    // The look of checks reads the check runs with this token.
    { name: "github-token", value: process.env.GITHUB_TOKEN },
    // GitHub signs each delivery with this secret.
    { name: "GH_HOOK", value: process.env.GH_HOOK },
  ],
  // POST /hooks/forge: the address of the webhook. The Hook may answer the Gates of checks alone.
  hooks: { forge: github({ secret: secret("GH_HOOK"), may: { answer: ["checks"] } }) },
});
