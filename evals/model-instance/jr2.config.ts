// The @model tier's instance config (ADR-0066): the @kind instance's shape (ADR-0010) with the
// last fake removed. Bring-up is the product's own path — one shared kind cluster with no image in it
// (`just e2e-kind-up`), on which `jr2 up` installs the Fence's prerequisites (ADR-0084), then
// `jr2 up` per scenario into a FRESH namespace; the workflows bind the seed Repo the suite serves
// in-cluster, and the fence admits that host alone (ADR-0051).
//
// The provider is REAL — a custom `harness.provider` (the home-lab vLLM) or a pi catalog provider
// (`anthropic`), as the profile says. Everything about it comes from `model-endpoint.json`, which the fixture
// materializes from the selected `evals/model-endpoints/<name>.json` before the converge
// (`workflows/_profile.ts` says why a file and not env). The one deployment-varying value that
// stays on env is the key (`JR2_MODEL_API_KEY`), never a file of this checkout. It is a literal
// Held secret (ADR-0059): `jr2 up` writes it into the held Secret `jr2-held-secrets-<pod>` of each
// Custodian whose Agents name it, which only that Custodian's `proxy` reads, and into the check
// pod's Secret, which `jr2 up` deletes after the check (ADR-0019, ADR-0084). The `harness`
// container holds only its Stand-in.
//
// NO IMAGE IS NAMED HERE (ADR-0038): this checkout's `jr2 up` builds and loads every image it
// deploys, including `images/default` below — the same Sandbox Image the @kind tier runs.

import { defineConfig } from "@jr2/orchestrator";
import { profile } from "./workflows/_profile.ts";

/** The name of the key's entry of `secrets`. */
const KEY = profile.key ?? "MODEL_API_KEY";

export default defineConfig({
  name: "jr2-e2e-model",
  git: {
    credentials: [
      { match: "seed.jr2-e2e-seed.svc.cluster.local/" },
      // The seed's push remote over ssh (ADR-0067), as the @kind instance names it: the
      // `continue-after-signed-push` claim's Binding. Its scenario writes both Secrets from the
      // seed's keys before `jr2 up`; any other scenario's `jr2 up` generates a deploy key nothing
      // authorizes, and that namespace's cache of `push.git` fails its probe and serves anyway.
      {
        match: "seed.jr2-e2e-seed.svc.cluster.local/srv/",
        sshKey: { secretRef: { name: "jr2-e2e-push-key" } },
        sign: { sshKey: { secretRef: { name: "jr2-e2e-sign-key" } }, name: "jr2 e2e signer", email: "signer@jr2.test" },
      },
    ],
  },
  // The @kind Size (ADR-0060): small enough for several trials in flight on one node, and the
  // ceiling the `noticed` claim's memory kill is measured against (ADR-0061).
  sandbox: { resources: { limits: { memory: "1Gi", cpu: "500m" } } },
  // The order system of the `mcp-then-pick` claim, whose Agent calls it, and of the `chart-borrow`
  // claim, whose Query does through the Instance Effector (ADR-0079): a fake MCP server the tier serves on the
  // host (`e2e/lib/fake-mcp.ts`), at a url that rides env, as the @kind tier's provider url
  // does: it is deployment-varying, and no definition reads it. This tier has no CA of its own, so
  // the server is plain HTTP and has no secret, which a server with no `secret` may be. In-cluster
  // the url reads empty, which is safe: the Harness and the Effector read what `jr2 up` resolved.
  mcp: { orders: { url: process.env.JR2_FAKE_MCP_URL ?? "" } },
  // No `egress` (ADR-0084): the list governs Workspace code alone. The endpoint of a profile with no key and the fake
  // MCP server are hosts that jr2 itself calls, from the Custodian, so neither needs an entry.
  // The key is a Held secret either way (ADR-0059), an entry of `secrets`. A catalog provider
  // (`profile.key`) reads a known model key, so the entry has that name, exactly as a user's instance
  // holds it; a custom provider names its entry with `secret`. A profile with no key has neither.
  ...(process.env.JR2_MODEL_API_KEY === undefined && profile.key === undefined
    ? {}
    : { secrets: [{ name: KEY, value: process.env.JR2_MODEL_API_KEY }] }),
  harness: {
    ...(profile.key !== undefined
      ? {}
      : {
          provider: {
            id: profile.id,
            api: profile.api,
            baseUrl: profile.baseUrl,
            ...(process.env.JR2_MODEL_API_KEY === undefined ? {} : { secret: KEY }),
            models: {
              [profile.model]: {
                ...(profile.contextWindow === undefined ? {} : { contextWindow: profile.contextWindow }),
                ...(profile.maxTokens === undefined ? {} : { maxTokens: profile.maxTokens }),
              },
            },
          },
        }),
    ...(profile.caBundle === undefined ? {} : { caBundle: profile.caBundle }),
  },
});
