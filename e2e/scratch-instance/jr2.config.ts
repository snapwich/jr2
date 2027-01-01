// The @kind tier's instance whose Workspaces have no Repo Slot (ADR-0051), so a node where a Sandbox shares
// `/work` by the group alone serves each one (ADR-0089). It names no Repo and no Sandbox Image: a Sandbox runs the stock
// one. The provider and its CA are the kind instance's (`e2e/kind-instance/jr2.config.ts` says why each is
// so); the World starts the scripted model per scenario and gives its name and key on env.

import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  name: "jr2-e2e-scratch",
  sandbox: { resources: { limits: { memory: "1Gi", cpu: "500m" } } },
  secrets: [{ name: "FAKE_MODEL_KEY", value: process.env.JR2_FAKE_PROVIDER_KEY }],
  harness: {
    provider: {
      id: "fake",
      api: "openai-completions",
      baseUrl: process.env.JR2_FAKE_PROVIDER_URL ?? "",
      secret: "FAKE_MODEL_KEY",
      models: { "model-x": { contextWindow: 200_000, maxTokens: 4096 } },
    },
    caBundle: "../.tmp/fake-provider-ca.crt",
  },
});
