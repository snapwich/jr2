import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    // The credential that the cluster uses to clone and push over ssh: the key in the Secret jr2-git-ssh.
    credentials: [{ match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } }],
  },
  // The key of the server, from .env.
  secrets: [{ name: "LOCAL_MODEL_API_KEY", value: process.env.LOCAL_MODEL_API_KEY }],
  harness: {
    // An OpenAI-compatible endpoint, such as vLLM or llama.cpp. An Agent names its model as local/<model>.
    provider: {
      id: "local",
      api: "openai-completions",
      // An https:// URL at a DNS name that a pod can resolve and reach, from .env. A key needs both.
      baseUrl: process.env.LOCAL_MODEL_URL ?? "",
      // The key that the server asks for: an entry of secrets. Only the Custodian gets its value.
      secret: "LOCAL_MODEL_API_KEY",
      // The key is the name that the endpoint gives for GET /v1/models. The limits agree with the server.
      models: { "qwen3.6-35b-a3b": { contextWindow: 65536, maxTokens: 8192 } },
    },
    // The CA that signed the server's certificate, relative to this folder. Commit it: a CA certificate is public.
    caBundle: "certs/ca.crt",
  },
});
