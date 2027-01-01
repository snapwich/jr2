// The @kind tier's instance with no Workspace: one Menu-only Agent, so `jr2 up` makes an Instance Custodian and no Sandbox
// node is of interest (ADR-0084). The provider and its CA are the kind instance's (`e2e/kind-instance/jr2.config.ts` says
// why each is so); the World starts the scripted model per scenario and gives its name and key on env.

import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  name: "jr2-e2e-menu",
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
