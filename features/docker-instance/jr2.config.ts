// The @kind tier's instance for Docker access (ADR-0085). Its own Instance, not a Workflow of the
// kind instance: `jr2 up` refuses a Machine with Docker access in the node's-kernel case, and the
// no-KVM profile converges the kind instance there. The provider, its CA and the seed Repo are the
// kind instance's (`features/kind-instance/jr2.config.ts` says why each is so); the World starts the
// scripted model per scenario and gives its name and key on env.
//
// The Egress list names each registry host that a scenario pulls from: a registry is a Tunneled
// host (ADR-0085), and jr2 adds no entry for Docker. Docker Hub needs its blob host
// `production.cloudfront.docker.com` beside `registry-1.docker.io` and `auth.docker.io`; Quay's
// blobs come from `cdn0<n>.quay.io`. A name that is not on the list is refused inside a container
// that Docker starts, as it is in the Agent's own programs.

import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  name: "jr2-e2e-docker",
  git: { credentials: [{ match: "seed.jr2-e2e-seed.svc.cluster.local/" }] },
  // A Sandbox with Docker access needs more than the kind tier's 1Gi: the daemon and its images use
  // the Size of the Sandbox.
  sandbox: { resources: { limits: { memory: "2Gi", cpu: "1" } } },
  egress: [
    "registry-1.docker.io",
    "auth.docker.io",
    "production.cloudfront.docker.com",
    "production.cloudflare.docker.com",
    "quay.io",
    "cdn01.quay.io",
    "cdn02.quay.io",
    "cdn03.quay.io",
    "example.com",
  ],
  harness: {
    provider: {
      id: "fake",
      api: "openai-completions",
      baseUrl: process.env.JR2_FAKE_PROVIDER_URL ?? "",
      apiKey: process.env.JR2_FAKE_PROVIDER_KEY,
      models: { "model-x": { contextWindow: 200_000, maxTokens: 4096 } },
    },
    caBundle: "../.tmp/fake-provider-ca.crt",
  },
});
