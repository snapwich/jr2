// The @kind tier's instance for Docker access (ADR-0085). Its own Instance, not a Workflow of the
// kind instance: `jr2 up` refuses a Machine with Docker access where the cluster's record names no
// RuntimeClass (ADR-0089), and the no-KVM profile converges the kind instance on such a cluster. The provider, its CA and the seed Repo are the
// kind instance's (`e2e/kind-instance/jr2.config.ts` says why each is so); the World starts the
// scripted model per scenario and gives its name and key on env.
//
// The Egress list names each registry host that a scenario pulls from: a registry is a Tunneled
// host (ADR-0085), and jr2 adds no entry for Docker. The scenarios pull Docker's official images
// from ECR Public (`public.ecr.aws`), whose blobs come from a CloudFront host that changes with the
// place of the caller (measured: `d5l0dvt14r5h8.cloudfront.net` from one host,
// `d2glxqk2uabbnd.cloudfront.net` from a hosted runner). So the list has `*.cloudfront.net`, and each
// converge of this Instance gives the warning of a `*.` entry: a test Instance accepts that channel,
// because no one host name is correct on each runner. Not from Docker Hub: it counts the pulls with
// no login of each address, and the release job's hosted runners share addresses.
// `example.com` is the name on the list that a container resolves. A name that is not on the list
// is refused inside a container that Docker starts, as it is in the Agent's own programs.

import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  name: "jr2-e2e-docker",
  git: { credentials: [{ match: "seed.jr2-e2e-seed.svc.cluster.local/" }] },
  // A Sandbox with Docker access needs more than the kind tier's 1Gi: the daemon and its images use
  // the Size of the Sandbox.
  sandbox: { resources: { limits: { memory: "2Gi", cpu: "1" } } },
  egress: ["public.ecr.aws", "*.cloudfront.net", "example.com"],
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
