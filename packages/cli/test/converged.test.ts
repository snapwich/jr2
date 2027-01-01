// The converged ConfigMap (ADR-0001, ADR-0059, ADR-0068, ADR-0084): what `jr2 up` writes for each
// Assembly, in the operator's format. The golden file `packages/operator/testdata/converged.cli.json` is what
// the real writer writes for one rich fixture Instance, through the real placement of its secrets;
// a Go test of the operator parses the file with unknown fields refused and composes each pod of it.
// `JR2_UPDATE_GOLDEN=1` writes the file again.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import {
  heldHostFault,
  heldSecretsOf,
  partsOf,
  resolveSize,
  secretPlacementsOf,
  gitClonesOf,
  gitPushesOf,
  gitPushSecretName,
  type CarriedEffect,
  type CarriedScript,
  type CarriedSize,
  assemblyCommandId,
  assemblyWorkspaceId,
  type JR2Config,
  type PlacementWalk,
  type WorkspacePod,
  placementWalkOf,
  scriptNodeClasses,
  type SandboxPort,
} from "@jr2/orchestrator/internal";
import {
  command as commandEffect,
  http,
  jr2Setup,
  query,
  script as scriptEffect,
  secret,
  text,
  workspace,
} from "@jr2/orchestrator";
import { z } from "zod";
import { KIT_COMMANDS } from "../src/converge/build.ts";
import {
  containerSecretObject,
  convergedConfigMap,
  convergedConfigRefusals,
  convergedOf,
  ConvergedRefusal,
  clusterCidrsOf,
  egressFactsOf,
  effectorSecretName,
  type ConvergedInput,
} from "../src/converge/converged.ts";

import { fixtures } from "./_orchestrator.ts";

const GOLDEN = new URL("../../operator/testdata/converged.cli.json", import.meta.url);

/** The values of the fixture's secrets: each one must appear in a Secret, and in nothing else. */
const VALUES = {
  ANTHROPIC_API_KEY: "sk-ant-api03-fixture-value-0001",
  GITHUB_TOKEN: "ghp_fixtureGithubTokenValue0002",
  aws: "aws-fixture-secret-value-0003",
  VLLM_API_KEY: "vllm-fixture-key-value-0004",
  GITLAB_PUSH: "gitlab-fixture-token-value-0007",
};

/** The source of each token of the fixture's `git.credentials`, as `secretPlacementsOf` gives it. */
const GIT_TOKENS: Parameters<typeof gitPushesOf>[1] = new Map([
  ["ACME_TOKEN", { kind: "secret", secret: "github", key: "token" }],
  ["GITLAB_PUSH", { kind: "literal", value: VALUES.GITLAB_PUSH }],
]);

const config: JR2Config = {
  name: "demo",
  secrets: [
    { name: "ANTHROPIC_API_KEY", value: VALUES.ANTHROPIC_API_KEY },
    { name: "GITHUB_TOKEN", value: VALUES.GITHUB_TOKEN, hosts: ["api.github.com"], scheme: "token" },
    { name: "LINEAR_TOKEN", valueFrom: { secretKeyRef: { name: "user-linear", key: "token" } } },
    { name: "aws", value: VALUES.aws },
    { name: "VLLM_API_KEY", value: VALUES.VLLM_API_KEY },
    { name: "ACME_TOKEN", valueFrom: { secretKeyRef: { name: "github", key: "token" } } },
    { name: "GITLAB_PUSH", value: VALUES.GITLAB_PUSH },
  ],
  harness: {
    env: [
      { name: "TEAM_REGION", value: "eu-fixture-region-0005" },
      { name: "TEAM_ZONE", valueFrom: { configMapKeyRef: { name: "team", key: "zone" } } },
    ],
    envFrom: [{ secretRef: { name: "team-env" } }],
    provider: {
      id: "local",
      api: "openai-completions",
      baseUrl: "https://vllm.lab.example/v1",
      secret: "VLLM_API_KEY",
      models: [{ id: "qwen" }],
    } as never,
  },
  mcp: { linear: { url: "https://mcp.linear.app/mcp", secret: "LINEAR_TOKEN" } },
  functions: { readyScriptPods: { default: 1, nodeClasses: { highmem: 2 } } },
  egress: ["registry.npmjs.org"],
  git: {
    credentials: [
      { match: "github.com/acme/", token: "ACME_TOKEN" },
      {
        match: "gitlab.example.com/",
        sshKey: { secretRef: { name: "gitlab-deploy-key" } },
        push: { token: "GITLAB_PUSH" },
        sign: { sshKey: { secretRef: { name: "signer" } }, name: "jr2 bot", email: "bot@example.test" },
      },
    ],
  },
  sandbox: {
    nodeSelector: { "kubernetes.io/arch": "amd64" },
    tolerations: [{ key: "jr2.dev/sandbox", operator: "Exists", effect: "NoSchedule" }],
    nodeClasses: { highmem: { nodeSelector: { pool: "highmem" } } },
    env: [
      { name: "BUILD_MODE", value: "fixture-build-mode-0006" },
      { name: "TEAM_REGISTRY", valueFrom: { configMapKeyRef: { name: "team", key: "registry" } } },
    ],
    envFrom: [{ configMapRef: { name: "build-env" } }],
  } as never,
};

const command = (name: string, secrets: string[]): CarriedEffect =>
  ({
    name,
    path: [],
    route: ["coder"],
    kind: "command",
    placement: "sandbox",
    argv: ["./deploy.sh"],
    secrets,
    timeoutMs: 600_000,
  }) as CarriedEffect;

/** A command that a Command pod runs with no secret (ADR-0068): with `pin`, with `files`, or both. */
const plainCommand = (name: string, of: { pin?: true; files?: string[] }): CarriedEffect =>
  ({
    name,
    path: [],
    route: ["coder"],
    kind: "command",
    placement: "sandbox",
    argv: ["pnpm", "test"],
    timeoutMs: 3_600_000,
    ...of,
  }) as CarriedEffect;

/** A Script (ADR-0090), as the walk gives it. */
const script = (name: string, of: { route?: string[]; pin?: boolean; timeoutMs?: number } = {}): CarriedScript => ({
  name,
  path: [],
  route: of.route ?? ["coder"],
  kind: "script",
  placement: "script-pod",
  pin: of.pin ?? false,
  idempotent: false,
  timeoutMs: of.timeoutMs ?? 3_600_000,
  secrets: [],
});

const coder: WorkspacePod = {
  path: [],
  route: ["coder"],
  secrets: ["GITHUB_TOKEN"],
  egress: ["registry.npmjs.org", "*.githubusercontent.com", { host: "api.github.com", intercept: true }],
  models: ["anthropic/claude-sonnet-4-6", "local/qwen"],
  mcp: [{ slot: "coder", path: [], entry: { server: "linear", tools: "*" } }],
  effects: [
    command("deploy", ["aws"]),
    plainCommand("tests", { pin: true }),
    plainCommand("scan", { files: ["report.json"] }),
  ],
  scripts: [script("verify", { pin: true }), script("summary")],
  bindings: { app: "https://github.com/acme/app.git", lib: undefined },
};
const review: WorkspacePod = {
  path: [],
  route: ["review"],
  secrets: [],
  egress: ["registry-1.docker.io", "auth.docker.io", "production.cloudfront.docker.com"],
  models: ["local/qwen"],
  effects: [],
  scripts: [script("notes", { route: ["review"] })],
  bindings: {},
  noSlot: true,
  nodeClass: "highmem",
};

const walk: PlacementWalk = {
  effects: [...coder.effects, ...coder.scripts!, ...review.scripts!].map((effect) => ({ workflow: "ticket", effect })),
  workspaces: [
    { workflow: "ticket", pod: coder },
    { workflow: "ticket", pod: review },
  ],
};

const sized = (carried: CarriedSize) => ({
  workflow: "ticket",
  size: resolveSize(carried.resources, undefined),
  carried,
});

/** The fixture's input, through the real placement and the real normalization of its secrets. */
export function fixtureInput(over: Partial<ConvergedInput> = {}): ConvergedInput {
  const lookups = {
    secretKeys: (s: string) => (s === "user-linear" || s === "github" ? ["token"] : undefined),
    valueLength: () => 32,
  };
  const placements = secretPlacementsOf(config, walk, lookups);
  const envFromKeys = new Map([
    ["secret/team-env", ["TEAM_ZONE", "REGION"]],
    ["configmap/build-env", ["REGISTRY"]],
  ]);
  const { manifest, values } = heldSecretsOf(config, placements.claimed, {
    envFromKeys,
    secretKeys: lookups.secretKeys,
    models: [...coder.models, ...review.models],
  });
  return {
    assembly: "0123456789ab",
    config,
    walk,
    sizes: [
      sized({
        path: [],
        route: ["coder"],
        resources: { limits: { cpu: "2", memory: "3Gi" } },
        user: { limits: { cpu: "500m", memory: "512Mi" } },
        userContainer: true,
        userImage:
          "registry.local/jr2-demo/user-sshd@sha256:5555555555555555555555555555555555555555555555555555555555555555",
        workGroup: 2000,
        projectContext: "worktree",
      }),
      sized({
        path: [],
        route: ["review"],
        resources: { limits: { cpu: "1", memory: "2Gi" } },
        nodeClass: "highmem",
        docker: true,
      }),
    ],
    placements,
    leftOut: { "kata-jr2": ["node-small-shm"] },
    heldManifest: manifest,
    heldValues: values,
    envFromKeys,
    kit: {
      harness:
        "ghcr.io/snapwich/jr2-harness:0.10.0@sha256:1111111111111111111111111111111111111111111111111111111111111111",
      proxy:
        "ghcr.io/snapwich/jr2-proxy:0.10.0@sha256:2222222222222222222222222222222222222222222222222222222222222222",
      effector:
        "ghcr.io/snapwich/jr2-effector:0.10.0@sha256:6666666666666666666666666666666666666666666666666666666666666666",
      guest:
        "ghcr.io/snapwich/jr2-guest:0.10.0@sha256:3333333333333333333333333333333333333333333333333333333333333333",
      dockerd:
        "ghcr.io/snapwich/jr2-dockerd:0.10.0@sha256:8888888888888888888888888888888888888888888888888888888888888888",
      orchestrator:
        "ghcr.io/snapwich/jr2-orchestrator:0.10.0@sha256:9999999999999999999999999999999999999999999999999999999999999999",
    },
    commands: KIT_COMMANDS,
    image: (image) =>
      image === undefined
        ? {
            ref: "registry.local/jr2-demo/sandbox-default@sha256:4444444444444444444444444444444444444444444444444444444444444444",
            fallbackUser: true,
          }
        : { ref: image, fallbackUser: false },
    orchestrator: {
      address: "jr2-orchestrator.jr2-demo.svc.cluster.local:9443",
      podLabels: { app: "jr2-orchestrator", "jr2.dev/instance": "demo" },
    },
    priorityClass: "jr2-sandbox",
    trust: "jr2-ca",
    gitPushes: gitPushesOf(config.git!.credentials!, GIT_TOKENS),
    gitClones: gitClonesOf(config.git!.credentials!, GIT_TOKENS),
    clusterCidrs: ["10.244.0.0/16", "10.96.0.0/16"],
    harnessConfig: {
      provider: {
        id: "local",
        api: "openai-completions",
        baseUrl: "https://vllm.lab.example/v1",
        secret: "VLLM_API_KEY",
        models: [{ id: "qwen" }],
      },
      mcp: { linear: { url: "https://mcp.linear.app/mcp", secret: "LINEAR_TOKEN" } },
    },
    effectValues: { aws: VALUES.aws },
    // An Agent of the fixture Instance has a guest harness (ADR-0086).
    guestModel: true,
    ...over,
  };
}

test("the writer's output for the fixture Instance is the golden file packages/operator/testdata/converged.cli.json", async () => {
  const { converged } = convergedOf(fixtureInput());
  const text = `${JSON.stringify(converged, null, 2)}\n`;
  if (process.env.JR2_UPDATE_GOLDEN === "1") await writeFile(GOLDEN, text);
  let want: unknown;
  try {
    want = JSON.parse(await readFile(GOLDEN, "utf8"));
  } catch (err) {
    assert.fail(`${(err as Error).message} — write it with JR2_UPDATE_GOLDEN=1`);
  }
  assert.deepEqual(
    JSON.parse(text),
    want,
    "the converged ConfigMap differs from packages/operator/testdata/converged.cli.json; if the change is meant, write it " +
      "with JR2_UPDATE_GOLDEN=1, and run `go test ./internal/workspace/...` in packages/operator/",
  );
});

// ADR-0052: the operator reads the nodes of each Workspace, and never a class's name.
test("each Workspace carries its own placement: its Node class's, or the Instance's own", () => {
  const { converged } = convergedOf(fixtureInput());
  const of = (route: string) =>
    converged.workspaces[assemblyWorkspaceId({ workflow: "ticket", route: [route] })]!.placement;
  assert.deepEqual(of("coder"), {
    nodeSelector: { "kubernetes.io/arch": "amd64" },
    tolerations: [{ key: "jr2.dev/sandbox", operator: "Exists", effect: "NoSchedule" }],
    leftOut: { "kata-jr2": ["node-small-shm"] },
  });
  assert.deepEqual(of("review"), { nodeSelector: { pool: "highmem" }, leftOut: { "kata-jr2": ["node-small-shm"] } });
  assert.doesNotMatch(JSON.stringify(converged.workspaces), /nodeClass/, "only the pool of script pods names one");
  // With no node left out, no Workspace's facts name one.
  assert.doesNotMatch(JSON.stringify(convergedOf(fixtureInput({ leftOut: {} })).converged), /leftOut/);
});

// ADR-0086: when an Agent of the Instance has a guest harness, the `proxy` of each Sandbox's Custodian serves
// `model.jr2.internal`; with none, no Workspace's facts name it, and the operator writes no key.
test("guestModel is in the proxy facts of each Workspace when an Agent has a guest harness, and in none else", () => {
  const on = convergedOf(fixtureInput()).converged;
  assert.ok(Object.keys(on.workspaces).length > 1);
  for (const [id, ws] of Object.entries(on.workspaces)) assert.equal(ws.proxy.guestModel, true, id);
  const off = convergedOf(fixtureInput({ guestModel: undefined })).converged;
  for (const [id, ws] of Object.entries(off.workspaces)) assert.equal("guestModel" in ws.proxy, false, id);
});

// ADR-0059, ADR-0076: `harness.env` and `harness.envFrom` go to the operator once for the Instance,
// for the `harness` container of each Custodian. A literal value is never in the ConfigMap: it is a
// key of the Secret `jr2-harness-env`, by the entry's name. Each key of `harness.envFrom` is an entry
// of its own, and an `env` entry wins over a key of the same name (TEAM_ZONE).
test("the converged facts carry harness.env as refs, and no value of it", () => {
  const { converged, secrets } = convergedOf(fixtureInput());
  assert.deepEqual(converged.harnessEnv, {
    env: [
      { name: "TEAM_REGION", valueFrom: { secretKeyRef: { name: "jr2-harness-env", key: "TEAM_REGION" } } },
      { name: "TEAM_ZONE", valueFrom: { configMapKeyRef: { name: "team", key: "zone" } } },
      { name: "REGION", valueFrom: { secretKeyRef: { name: "team-env", key: "REGION" } } },
    ],
  });
  const text = JSON.stringify(convergedConfigMap({ name: "demo", namespace: "jr2-demo", converged }));
  assert.ok(!text.includes("eu-fixture-region-0005"), "a value of harness.env is in the ConfigMap");
  assert.ok(!JSON.stringify(secrets).includes("eu-fixture-region-0005"), "a container's Secret holds harness.env");
  // No harness.env: no field.
  const none = convergedOf(
    fixtureInput({ config: { ...config, harness: { ...config.harness, env: [], envFrom: [] } } }),
  );
  assert.equal(none.converged.harnessEnv, undefined);
});

// ADR-0059, ADR-0076: `sandbox.env` and `sandbox.envFrom` go to the operator once for the Instance,
// for the `sandbox` container of each Sandbox. A literal value is never in the ConfigMap: it is a key
// of the Secret `jr2-sandbox-env`, by the entry's name, apart from the Harness's tier.
test("the converged facts carry sandbox.env as refs, and no value of it", () => {
  const { converged, secrets } = convergedOf(fixtureInput());
  assert.deepEqual(converged.sandboxEnv, {
    env: [
      { name: "BUILD_MODE", valueFrom: { secretKeyRef: { name: "jr2-sandbox-env", key: "BUILD_MODE" } } },
      { name: "TEAM_REGISTRY", valueFrom: { configMapKeyRef: { name: "team", key: "registry" } } },
      { name: "REGISTRY", valueFrom: { configMapKeyRef: { name: "build-env", key: "REGISTRY" } } },
    ],
  });
  assert.ok(!JSON.stringify(converged.harnessEnv).includes("BUILD_MODE"), "sandbox.env is in the Harness's tier");
  assert.ok(!JSON.stringify(converged.sandboxEnv).includes("TEAM_ZONE"), "harness.env is in the Sandbox's tier");
  const text = JSON.stringify(convergedConfigMap({ name: "demo", namespace: "jr2-demo", converged }));
  assert.ok(!text.includes("fixture-build-mode-0006"), "a value of sandbox.env is in the ConfigMap");
  assert.ok(!JSON.stringify(secrets).includes("fixture-build-mode-0006"), "a container's Secret holds sandbox.env");
  const none = convergedOf(
    fixtureInput({ config: { ...config, sandbox: { ...config.sandbox, env: [], envFrom: [] } } }),
  );
  assert.equal(none.converged.sandboxEnv, undefined);
});

test("the facts of a Workspace: its id is the Orchestrator's, and proxy, the Harness and the Effector each get their own part", () => {
  const { converged } = convergedOf(fixtureInput());
  const ids = Object.keys(converged.workspaces);
  assert.equal(ids.length, 2);
  const c = Object.values(converged.workspaces).find((w) => w.user !== undefined)!;
  assert.deepEqual(
    c.proxy.held?.map((h) => [h.name, h.secret, h.key, h.sandbox === true]),
    [
      ["ANTHROPIC_API_KEY", `jr2-held-secrets-${ids[0]}`, "ANTHROPIC_API_KEY", false],
      ["GITHUB_TOKEN", `jr2-held-secrets-${ids[0]}`, "GITHUB_TOKEN", true],
      ["LINEAR_TOKEN", "user-linear", "token", false],
      ["VLLM_API_KEY", `jr2-held-secrets-${ids[0]}`, "VLLM_API_KEY", false],
    ],
  );
  assert.deepEqual(
    c.proxy.held?.map((h) => [h.name, h.scheme]),
    [
      ["ANTHROPIC_API_KEY", undefined],
      ["GITHUB_TOKEN", "token"],
      ["LINEAR_TOKEN", undefined],
      ["VLLM_API_KEY", undefined],
    ],
    "a stated scheme rides the fact to proxy (ADR-0059)",
  );
  assert.deepEqual(
    c.proxy.targets?.map((t) => t.id),
    ["model-anthropic", "model-local", "mcp-linear"],
    "a model target per provider, an MCP target per remote server (ADR-0059)",
  );
  assert.deepEqual(
    c.harness.heldSecrets,
    ["ANTHROPIC_API_KEY", "VLLM_API_KEY", "LINEAR_TOKEN"],
    "the Stand-ins of its Agents' keys",
  );
  assert.deepEqual(c.harness.grantedSecrets, ["GITHUB_TOKEN"]);
  assert.deepEqual(c.env, [{ name: "GITHUB_TOKEN", value: "jr2-held-GITHUB_TOKEN" }], "a Stand-in, never a value");
  assert.deepEqual(c.secrets.effector, [{ name: "aws", secret: effectorSecretName(ids[0]!), key: "aws" }]);
  const acme = gitPushSecretName("github.com/acme/");
  assert.deepEqual(c.secrets.push, [acme], "the push folder of the entry that the bound url matches");
  // Each key of the user's own Secrets is named, never copied (ADR-0051).
  const gitlab = gitPushSecretName("gitlab.example.com/");
  assert.deepEqual(converged.gitCredentials, [
    {
      match: "github.com/acme/",
      push: {
        name: acme,
        files: [
          { name: "entry.json", secret: acme, key: "entry.json" },
          { name: "password", secret: "github", key: "token" },
        ],
      },
      token: { secret: "github", key: "token" },
    },
    {
      match: "gitlab.example.com/",
      push: {
        name: gitlab,
        files: [
          { name: "entry.json", secret: gitlab, key: "entry.json" },
          { name: "password", secret: gitlab, key: "password" },
          { name: "sign.identity", secret: "signer", key: "identity" },
        ],
      },
      secrets: ["gitlab-deploy-key", "signer"],
    },
  ]);
  assert.deepEqual(
    Object.values(c.commands ?? {}).map((f) => f.slot),
    ["deploy", "tests", "scan", "verify"],
  );
  assert.deepEqual(c.proxy.repos, [{ slot: "app", url: "https://github.com/acme/app.git" }]);
});

test("each value is in the Secret of the one container that holds it, and in no ConfigMap", () => {
  const input = fixtureInput();
  const { converged, secrets } = convergedOf(input);
  const cm = JSON.stringify(convergedConfigMap({ name: "demo", namespace: "jr2-demo", converged }));
  for (const value of Object.values(VALUES)) assert.ok(!cm.includes(value), "no value in the converged ConfigMap");
  assert.deepEqual(
    secrets.map((s) => [s.container, Object.keys(s.data)]),
    [
      ["proxy", ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "VLLM_API_KEY"]],
      ["effector", ["aws"]],
      ["proxy", ["VLLM_API_KEY"]],
    ],
    "one Secret for each container that holds a value: the model and granted keys for proxy, the Effect secret for the Effector",
  );
  for (const s of secrets) {
    const obj = containerSecretObject({ name: "demo", namespace: "jr2-demo", secret: s }) as {
      data: Record<string, string>;
      stringData?: unknown;
    };
    assert.equal(obj.stringData, undefined, "data, never stringData (ADR-0059)");
    for (const [k, v] of Object.entries(obj.data)) assert.equal(Buffer.from(v, "base64").toString(), s.data[k]);
  }
  const parsed = JSON.parse(cm) as { immutable: boolean; metadata: { name: string } };
  assert.equal(parsed.immutable, true);
  assert.equal(parsed.metadata.name, "jr2-converged-0123456789ab");
});

test("`jr2 check` refuses a bad entry of the Instance's Egress list also when no Workspace reads the list (ADR-0084)", () => {
  const refusals = convergedConfigRefusals(
    { egress: ["a.example.com", "10.1.2.3:443"] },
    { effects: [], workspaces: [] },
  );
  assert.equal(refusals.length, 1);
  assert.match(
    refusals[0]!,
    /^jr2\.config\.ts at egress\[1\] "10\.1\.2\.3:443" is an address, and an address is never an entry/,
  );
});

test("`jr2 check` and `jr2 up` refuse a host of a Held secret that proxy would refuse, for each way a secret gets a host (ADR-0059)", () => {
  // One Workspace that holds a granted secret, a catalog provider's key and an MCP server's secret.
  const pod = (over: Partial<WorkspacePod> = {}): PlacementWalk => ({
    effects: [],
    workspaces: [
      {
        workflow: "ticket",
        pod: { path: [], route: ["coder"], secrets: [], models: [], effects: [], bindings: {}, ...over },
      },
    ],
  });
  const refusal = (config: JR2Config, walk: PlacementWalk): string => {
    const out = convergedConfigRefusals(config, walk);
    assert.equal(out.length, 1, JSON.stringify(out));
    // `heldSecretsOf`, which `jr2 up` runs with the cluster's facts, makes the same refusal.
    const claimed = secretPlacementsOf(config, walk).claimed;
    assert.throws(() => heldSecretsOf(config, claimed), { message: out[0] });
    return out[0]!;
  };
  const DNS = "a DNS name that its certificate names";
  const ADDRESS =
    "which is an address. The Custodian binds a Held secret to a DNS name only, and checks that name against the " +
    "certificate of the host.";
  const granted = pod({ secrets: ["TOKEN"] });

  // A `hosts` entry: each spelling of an address that proxy's `isAddressLike` reads, with a port and with none.
  for (const [entry, shown] of [
    ["10.1.2.3", "10.1.2.3"],
    ["10.1.2.3:8443", "10.1.2.3:8443"],
    ["https://10.1.2.3:8443/v1", "10.1.2.3:8443"],
    ["[fd00::1]:8443", "[fd00::1]:8443"],
    ["fd00::1", "fd00::1"],
    ["127.1", "127.1"],
    ["0x7f.1", "0x7f.1"],
    ["svc.2130706433", "svc.2130706433"],
    ["localhost:8443", "localhost:8443"],
    ["api.localhost", "api.localhost"],
  ] as const) {
    const config = { secrets: [{ name: "TOKEN", value: "t-fixture-value", hosts: [entry] }] };
    assert.equal(
      refusal(config, granted),
      `secrets[0].hosts: the Held secret TOKEN would go to ${shown}, ${ADDRESS} Write the host as ${DNS} (ADR-0059)`,
      entry,
    );
  }

  // An MCP server's url, when its secret is the binding's default host.
  const mcp = { mcp: { notes: { url: "https://192.168.1.20:8443/mcp", secret: "NOTES_TOKEN" } } };
  assert.equal(
    refusal(
      { secrets: [{ name: "NOTES_TOKEN", value: "t-fixture-value" }], ...mcp },
      pod({ mcp: [{ slot: "coder", path: [], entry: { server: "notes", tools: "*" } }] }),
    ),
    `mcp.notes.url: the Held secret NOTES_TOKEN would go to 192.168.1.20:8443, ${ADDRESS} Serve it at ${DNS}, ` +
      "or remove its secret: a server with no secret can be an address (ADR-0059)",
  );

  // A catalog provider's gateway, which a known model key with no `hosts` is bound to.
  assert.equal(
    refusal(
      {
        secrets: [{ name: "ANTHROPIC_API_KEY", value: "sk-ant-fixture-value" }],
        harness: { catalog: { anthropic: { baseUrl: "https://[fd00::7]:4000" } } },
      },
      pod({ models: ["anthropic/claude-sonnet-4-6"] }),
    ),
    `harness.catalog.anthropic.baseUrl: the Held secret ANTHROPIC_API_KEY would go to [fd00::7]:4000, ${ADDRESS} ` +
      `Serve the gateway at ${DNS} (ADR-0059)`,
  );

  // Each name that proxy takes is taken; an entry that no pod claims is not a Held secret, and is not checked here.
  for (const entry of ["gateway.corp.example", "gateway.corp.example:8443", "10-1-2-3.corp.example"]) {
    const config = { secrets: [{ name: "TOKEN", value: "t-fixture-value", hosts: [entry] }] };
    assert.deepEqual(convergedConfigRefusals(config, granted), [], entry);
  }
  assert.deepEqual(
    convergedConfigRefusals({ secrets: [{ name: "TOKEN", value: "t-fixture-value", hosts: ["10.1.2.3"] }] }, pod()),
    [],
  );
  // A server with no secret, and a provider with no key, hold no Held secret: an address is theirs to use.
  assert.deepEqual(
    convergedConfigRefusals(
      {
        mcp: { notes: { url: "http://192.168.1.20:8080/mcp" } },
        harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "https://10.0.0.5:8000/v1" } },
      } as JR2Config,
      pod({ models: ["vllm/qwen"], mcp: [{ slot: "coder", path: [], entry: { server: "notes", tools: "*" } }] }),
    ),
    [],
  );
});

test("`jr2 check` and `jr2 up` refuse a bound Repo url whose host proxy would refuse, before anything is applied (ADR-0053, ADR-0084)", () => {
  const pod = (bindings: Record<string, string | undefined>): PlacementWalk => ({
    effects: [],
    workspaces: [
      { workflow: "ticket", pod: { path: [], route: ["coder"], secrets: [], models: [], effects: [], bindings } },
    ],
  });
  const ADDRESS =
    "is an address. A Sandbox reaches a Repo by a DNS name only: the Custodian's resolver answers that name, and the " +
    "Custodian serves it with a certificate for that name.";
  const FIX = "Bind a url whose host is a DNS name (ADR-0053, ADR-0084)";

  // Each spelling of an address that proxy's `isAddressLike` reads, in each form of a url that git takes.
  for (const [url, host] of [
    ["https://10.0.0.5/acme/app.git", "10.0.0.5"],
    ["https://10.0.0.5:8443/acme/app.git", "10.0.0.5"],
    ["http://127.1/acme/app", "127.0.0.1"],
    ["https://[fd00::1]:8443/acme/app", "fd00::1"],
    ["ssh://git@192.168.1.20:2222/acme/app.git", "192.168.1.20"],
    ["git@192.168.1.20:acme/app.git", "192.168.1.20"],
    ["git@127.1:acme/app.git", "127.1"],
    ["git@git.0x7f:acme/app.git", "git.0x7f"],
    ["git@svc.2130706433:acme/app.git", "svc.2130706433"],
    ["https://localhost:8443/acme/app", "localhost"],
    ["git@git.localhost:acme/app.git", "git.localhost"],
  ] as const) {
    assert.deepEqual(
      convergedConfigRefusals({}, pod({ app: url })),
      [`workflow "ticket": Repo Slot "app" binds ${JSON.stringify(url)}, and its host ${host} ${ADDRESS} ${FIX}`],
      url,
    );
  }

  // A name that proxy does not read as a Repo's host.
  assert.deepEqual(convergedConfigRefusals({}, pod({ app: "https://git_host.corp.example/acme/app" })), [
    'workflow "ticket": Repo Slot "app" binds "https://git_host.corp.example/acme/app", and its host ' +
      "git_host.corp.example is not a DNS name that the Custodian can serve: labels of letters, digits and -, at " +
      `most 253 characters in all. ${FIX}`,
  ]);

  // A url that the Repo cache does not fetch from: a local path in each spelling, and a git:// url.
  const CACHE =
    "A Sandbox fetches a Repo from the Repo cache of the Instance, and the cache fetches over https, http and ssh " +
    "only. Bind an https, http or ssh url (ADR-0051, ADR-0053)";
  for (const [url, what] of [
    ["/srv/git/app.git", "a path on a disk"],
    ["file:///srv/git/app.git", "a path on a disk"],
    ["git://git.corp.example/acme/app.git", "a git:// url"],
    ["git://10.0.0.5/acme/app.git", "a git:// url"],
  ] as const) {
    assert.deepEqual(
      convergedConfigRefusals({}, pod({ app: url })),
      [`workflow "ticket": Repo Slot "app" binds ${JSON.stringify(url)}, which is ${what}. ${CACHE}`],
      url,
    );
  }

  // A DNS name is taken, also one whose labels hold digits; an open slot has no url.
  assert.deepEqual(
    convergedConfigRefusals(
      {},
      pod({
        app: "https://github.com/acme/app.git",
        lib: "git@git-10.corp.example:acme/lib.git",
        docs: "ssh://git@10-0-0-5.corp.example:2222/acme/docs",
        open: undefined,
      }),
    ),
    [],
  );

  // `convergedOf`, which `jr2 up` runs with the cluster's facts, makes the same refusal.
  const input = fixtureInput();
  const atAddress = pod({ app: "https://10.0.0.5/acme/app.git" });
  const refusal = convergedConfigRefusals({}, atAddress)[0]!;
  assert.throws(
    () =>
      convergedOf({
        ...input,
        walk: {
          ...input.walk,
          workspaces: input.walk.workspaces.map((w, i) =>
            i === 0 ? { ...w, pod: { ...w.pod, bindings: { app: "https://10.0.0.5/acme/app.git" } } } : w,
          ),
        },
      }),
    { message: refusal },
  );
});

test("heldHostFault is proxy's rule: an address in any spelling, and a name that is not labels of 1 to 63 characters (ADR-0059, ADR-0084)", () => {
  for (const host of [
    "10.0.0.5",
    "fd00::1",
    "::ffff:10.0.0.5",
    "127.1",
    "2130706433",
    "x.0x7f",
    "localhost",
    "a.localhost",
  ]) {
    assert.equal(heldHostFault(host), "address", host);
  }
  for (const host of [`${"a".repeat(64)}.example`, `${"a.".repeat(127)}com`, "a..b", "a b"]) {
    assert.equal(heldHostFault(host), "name", host);
  }
  for (const host of ["api.example.com", "my_host.lan", "x-1.example", `${"a".repeat(63)}.example`]) {
    assert.equal(heldHostFault(host), undefined, host);
  }
});

test("the Egress list's refusals (ADR-0084): an address, a port of the Custodian, two raw hosts on one port, a wildcard intercept", () => {
  assert.throws(() => egressFactsOf(["10.0.0.5"], "w"), ConvergedRefusal);
  assert.throws(() => egressFactsOf([{ host: "192.168.1.4", port: 22 }], "w"), /an address is never an entry/);
  assert.throws(() => egressFactsOf(["git.corp.example:8443"], "w"), /a port of the Custodian/);
  assert.throws(() => egressFactsOf(["db.corp.example:53"], "w"), /a port of the Custodian/);
  assert.throws(
    () => egressFactsOf(["git.corp.example:22", "other.corp.example:22"], "w"),
    /two hosts on port 22 that speak neither TLS nor HTTP, "git.corp.example" and "other.corp.example"/,
  );
  assert.throws(() => egressFactsOf([{ host: "*.example.com", intercept: true }], "w"), /exact name/);
  assert.deepEqual(
    egressFactsOf(["Git.Corp.Example:22", "a.example.com", { host: "b.example.com", intercept: true }], "w"),
    [
      { host: "git.corp.example", port: 22, raw: true },
      { host: "a.example.com" },
      { host: "b.example.com", intercept: true },
    ],
  );
});

test("the converged ConfigMap states no RuntimeClass and no Level: they are facts of the cluster (ADR-0089)", () => {
  const { converged } = convergedOf(fixtureInput());
  assert.equal(converged.version, 4);
  assert.doesNotMatch(JSON.stringify(converged), /isolation|runtimeClass|"level"/i);
  assert.ok(
    Object.values(converged.workspaces).some((w) => w.docker !== undefined),
    "the fixture has Docker access",
  );
});

/** The fixture's input, with these Effects in the first Workspace and this image for its Command pods. */
function withCommands(effects: CarriedEffect[], effector?: { image: string }): ConvergedInput {
  const input = fixtureInput();
  const pod: WorkspacePod = { ...coder, scripts: [], effects, ...(effector ? { effector } : {}) };
  return {
    ...input,
    walk: {
      effects: effects.map((effect) => ({ workflow: "ticket", effect })),
      workspaces: [{ workflow: "ticket", pod }, input.walk.workspaces[1]!],
    },
  };
}
const commandsOf = (input: ConvergedInput) =>
  convergedOf(input).converged.workspaces[assemblyWorkspaceId({ workflow: "ticket", route: ["coder"] })]!.commands;

/** The facts of a Workspace's commands by slot, for a Workspace whose slots differ. */
const bySlot = (facts: ReturnType<typeof commandsOf>) =>
  Object.fromEntries(Object.values(facts!).map((f) => [f.slot, f]));

test("a command with only pin or files has the facts of a Command pod, and no secret (ADR-0068)", () => {
  const image = fixtureInput().image(undefined).ref;
  const facts = bySlot(commandsOf(fixtureInput()));
  for (const slot of ["tests", "scan"]) {
    assert.deepEqual(facts[slot], { slot, image, fallbackUser: true, deadlineSeconds: 3900 }, slot);
  }
  assert.deepEqual(
    facts["deploy"]!.secrets?.map((s) => s.name),
    ["aws"],
    "the command with a secret keeps its own",
  );
  // A command in the Sandbox has no pod, so the ConfigMap has no facts of it.
  const live = { ...plainCommand("lint", {}), placement: "harness" } as CarriedEffect;
  assert.equal(commandsOf(withCommands([live])), undefined);
});

test("the facts of a real `command()`: a secret in the `text` of a file reaches its Command pod (ADR-0067, ADR-0068)", () => {
  const machine = jr2Setup({
    actors: {
      sign: commandEffect(["cosign", "sign"], {
        files: [{ to: ".docker/config.json", text: text`{"auth":"${secret("aws")}"}` }],
        worktree: false,
        tail: 0,
        timeout: "1h",
      }),
      tests: commandEffect(["pnpm", "test"], { pin: true }),
      lint: commandEffect(["pnpm", "lint"]),
    },
  }).createMachine({ id: "real" });
  const effects = partsOf([machine]).effects.map((e) => ({ ...e, route: ["coder"] }) as CarriedEffect);
  const facts = bySlot(commandsOf(withCommands(effects)));
  assert.deepEqual(Object.keys(facts).sort(), ["sign", "tests"], "a command in the Sandbox has no facts");
  assert.deepEqual(
    facts["sign"]!.secrets?.map((s) => s.name),
    ["aws"],
  );
  assert.equal(facts["tests"]!.secrets, undefined);
  assert.equal(facts["tests"]!.deadlineSeconds, 3900);
  const sign = effects.find((e) => e.name === "sign") as Extract<CarriedEffect, { kind: "command" }>;
  assert.deepEqual([sign.files, sign.worktree], [[".docker/config.json"], false]);
});

test("each Command pod of a Workspace has the image that the Workspace states, with a secret or with none (ADR-0068)", () => {
  const ref = "registry.example/tools@sha256:9999999999999999999999999999999999999999999999999999999999999999";
  const facts = commandsOf(
    withCommands([command("deploy", ["aws"]), plainCommand("tests", { pin: true })], { image: ref }),
  )!;
  assert.deepEqual(
    Object.values(facts).map((f) => [f.image, f.fallbackUser]),
    [
      [ref, undefined],
      [ref, undefined],
    ],
  );
});

test("two commands of one Workspace at one slot name each have their own facts, by the route and the slot (ADR-0068)", () => {
  const at = (route: string[], e: CarriedEffect): CarriedEffect =>
    ({ ...e, route, timeoutMs: 1_200_000 }) as CarriedEffect;
  const input = withCommands([
    command("deploy", ["aws"]),
    at(["coder", "release"], plainCommand("deploy", { pin: true })),
  ]);
  assert.deepEqual(convergedConfigRefusals(config, input.walk), []);
  const facts = commandsOf(input)!;
  assert.deepEqual(Object.keys(facts), [
    assemblyCommandId({ route: ["coder"], slot: "deploy" }),
    assemblyCommandId({ route: ["coder", "release"], slot: "deploy" }),
  ]);
  assert.deepEqual(
    Object.values(facts).map((f) => [f.slot, f.secrets?.map((s) => s.name), f.deadlineSeconds]),
    [
      ["deploy", ["aws"], 900],
      ["deploy", undefined, 1500],
    ],
    "the pod of the second one gets no secret of the first",
  );
});

const functionsOf = (over: Partial<ConvergedInput> = {}) => convergedOf(fixtureInput(over)).converged.functions;

test("the facts of the pods of functions: the Orchestrator's Kit image, and the pool of each selection that a Workspace with a Script has (ADR-0052, ADR-0090)", () => {
  const { converged } = convergedOf(fixtureInput());
  const [own, highmem] = Object.values(converged.workspaces).map((w) => w.placement);
  assert.deepEqual(converged.functions, {
    image: fixtureInput().kit.orchestrator,
    // The placement is that of a Workspace of the selection, with the nodes that this converge left out.
    readyScriptPods: [
      { size: 1, placement: own },
      { nodeClass: "highmem", size: 2, placement: highmem },
    ],
  });
  assert.deepEqual(
    functionsOf({ config: { ...config, functions: undefined } })?.readyScriptPods?.map((s) => s.size),
    [1, 1],
    "the default of the config",
  );
  assert.deepEqual(
    functionsOf({ config: { ...config, functions: { readyScriptPods: 0 } } })?.readyScriptPods?.map((s) => s.size),
    [0, 0],
    "0 is a size: the operator reads that there is no pool there",
  );
});

test("each selection is in the pool one time, and only when a Workspace with a Script has it; with no Script and no Query there are no facts of functions", () => {
  const of = (pods: WorkspacePod[], effects: CarriedEffect[] = pods.flatMap((p) => p.scripts ?? [])) => {
    const input = fixtureInput();
    return functionsOf({
      walk: {
        effects: effects.map((effect) => ({ workflow: "ticket", effect })),
        workspaces: pods.map((pod) => ({ workflow: "ticket", pod })),
      },
      sizes: pods.map((pod) => ({
        ...input.sizes[0]!,
        carried: { path: [], route: pod.route, ...(pod.nodeClass ? { nodeClass: pod.nodeClass } : {}) },
      })),
    });
  };
  const none = { ...review, scripts: undefined };
  const two = [review, { ...review, route: ["second"], scripts: [script("notes", { route: ["second"] })] }];
  const plain = { ...coder, effects: [], scripts: undefined };
  assert.deepEqual(
    of([plain, ...two])?.readyScriptPods?.map((s) => s.nodeClass),
    ["highmem"],
  );
  assert.equal(of([plain, none]), undefined);
  const read = http({ method: "GET", url: "https://e.test", idempotent: true });
  const machine = jr2Setup({
    actors: { count: query(async () => 1, { output: z.number(), uses: { read } }) },
  }).createMachine({ id: "asks" });
  const asked = placementWalkOf([{ name: "asks", machine }]);
  assert.deepEqual(
    of(
      [],
      asked.effects.map((e) => e.effect),
    ),
    { image: fixtureInput().kit.orchestrator },
    "a Query with no Workspace: the image, and no pool",
  );
});

test("a pinned Script has the facts of a Command pod, by the id of its route and its slot, with no secret; one with no pin has none (ADR-0068, ADR-0090)", () => {
  // The walk of a real Machine, with a Script below the body and one in it.
  const output = z.string();
  const inner = jr2Setup({
    actors: { verify: scriptEffect(async () => "ok", { output, pin: true, timeout: "20m" }) },
  }).createMachine({ id: "inner" });
  const body = jr2Setup({
    actors: {
      inner,
      verify: scriptEffect(async () => "ok", { output, pin: true }),
      summary: scriptEffect(async () => "ok", { output }),
    },
  }).createMachine({
    id: "body",
    initial: "a",
    on: { "workspace.lost": ".lost" } as never,
    states: { a: {}, lost: { type: "final" } },
  });
  const image = "registry.example/tools@sha256:9999999999999999999999999999999999999999999999999999999999999999";
  const machine = workspace(body, { repos: { app: "https://e.test/app.git" }, effector: { image } });
  const walk = placementWalkOf([{ name: "ticket", machine }]);
  assert.deepEqual(convergedConfigRefusals(config, walk), []);
  const { converged } = convergedOf(
    fixtureInput({ walk, sizes: [sized({ path: [], route: [] })], placements: { sandbox: [], held: [] } }),
  );
  const facts = Object.values(converged.workspaces)[0]!.commands;
  assert.deepEqual(facts, {
    [assemblyCommandId({ route: [], slot: "verify" })]: { slot: "verify", script: true, image, deadlineSeconds: 3900 },
    [assemblyCommandId({ route: ["inner"], slot: "verify" })]: {
      slot: "verify",
      script: true,
      image,
      deadlineSeconds: 1500,
    },
  });
});

test("what a run asks the operator for is what the CLI wrote: the ready pod of the Node class of its workspace(), and a Command pod by an id that the facts have (ADR-0052, ADR-0068, ADR-0090)", async (t) => {
  const { FakeCommandPods, functionRig, FUNCTION_ASSEMBLY, readyCuts, waitFor, worktreeWith } = fixtures;
  const worktree = "/work/app/jr2-run-1";
  // Two pinned Scripts at one slot name, one in the body of a `workspace()` and one in a Machine below it.
  const pinned = scriptEffect(async () => "ok", { output: z.string(), pin: true });
  const input = { worktree, sha: "a".repeat(40) };
  const inner = jr2Setup({ actors: { verify: pinned } }).createMachine({
    id: "inner",
    initial: "a",
    states: { a: { invoke: { src: "verify", input: input as never } } },
  });
  const body = jr2Setup({ actors: { cut: worktreeWith(readyCuts), inner, verify: pinned } }).createMachine({
    id: "body",
    initial: "cutting",
    on: { "workspace.lost": ".lost" },
    states: {
      cutting: { invoke: { src: "cut", input: { path: worktree, branch: "jr2/run-1" }, onDone: "running" } },
      running: { invoke: [{ src: "inner" }, { src: "verify", input: input as never }] },
      lost: { type: "final" },
    },
  } as never);
  const machine = workspace(body as never, { repos: { app: "https://e.test/app.git" }, nodeClass: "highmem" });
  const loaded = [{ name: "w", machine: machine as never }];

  const walk = placementWalkOf(loaded);
  const { converged } = convergedOf(
    fixtureInput({
      assembly: FUNCTION_ASSEMBLY,
      walk,
      sizes: partsOf([machine as never]).sizes.map((carried) => ({ ...sized(carried), workflow: "w" })),
      placements: { sandbox: [], held: [] },
    }),
  );

  const commandPods = new FakeCommandPods();
  let objects: Map<string, { uid: string; assembly: string }> | undefined;
  const sandbox: SandboxPort = {
    place: async ({ name }) => void objects!.set(name, { uid: `uid-${name}`, assembly: FUNCTION_ASSEMBLY }),
    provision: async () => ({ endpoint: "http://harness.invalid" }),
    harnessRestarts: () => () => {},
    attach: async () => ({ repos: { app: "/work/app" }, bases: { app: "main" } }),
    renew: async () => {},
    releaseHold: async () => {},
    continuity: () => () => {},
    memoryFault: async () => undefined,
    destroy: async () => {},
  };
  const never = () => new Promise<never>(() => {});
  const transport = { proven: true, replicas: async () => ["10.0.0.9"], send: never, sendBytes: never };
  const call = { call: "program", argv: ["git", "status"], timeoutMs: 1000, maxOutput: 1024 };
  const rig = await functionRig(t, machine as never, () => ({ fn: (f) => f.ask(call) }), undefined, {
    sandbox,
    commandPods,
    effector: () => ({ placement: "sandbox", service: "s", transport }),
  });
  objects = rig.objects;
  const { host, functions, start } = rig.boot();
  functions.keepReady(FUNCTION_ASSEMBLY, scriptNodeClasses(loaded));
  const objectsNow = () => rig.written().map((name) => rig.kube.object("functions", name)!);
  await waitFor(() => objectsNow().length === 1);
  const runId = await start();
  await waitFor(() => commandPods.objects.size === 2);

  // Each object of the pool has a selection that the operator finds in the facts, and one of them became a pod of the run.
  const known = converged.functions!.readyScriptPods!.map(({ nodeClass }) => nodeClass);
  assert.deepEqual(known, ["highmem"]);
  const ready = objectsNow().filter(({ spec }) => spec.selection !== undefined);
  assert.ok(ready.every(({ spec }) => spec.selection!.assembly === converged.assembly));
  assert.ok(ready.every(({ spec }) => known.includes(spec.selection!.nodeClass!)));
  assert.ok(ready.some(({ spec }) => spec.take?.unit.kind === "pinned"));

  const facts = Object.values(converged.workspaces)[0]!.commands!;
  const asked = [...commandPods.objects.values()].map(({ spec }) => spec["command"] as string);
  assert.deepEqual(asked.sort(), Object.keys(facts).sort());
  assert.ok(Object.values(facts).every((f) => f.script === true && f.slot === "verify"));
  await host.cancel(runId);
});

test("pinned Scripts count in the bounds of the Command pods of a Workspace (ADR-0068, ADR-0090)", async () => {
  const bounds = JSON.parse(
    await readFile(new URL("../../operator/testdata/command-bounds.json", import.meta.url), "utf8"),
  ) as { maxCommands: number; maxDeadlineSeconds: number };
  const walkOf = (scripts: CarriedScript[], effects: CarriedEffect[] = []) => ({
    effects: [],
    workspaces: [{ workflow: "ticket", pod: { ...coder, effects, scripts } }],
  });
  const many = Array.from({ length: bounds.maxCommands }, (_, i) => script(`s${i}`, { pin: true }));
  assert.deepEqual(convergedConfigRefusals(config, walkOf([...many, script("free")])), []);
  assert.match(
    convergedConfigRefusals(config, walkOf(many, [plainCommand("tests", { pin: true })])).join("\n"),
    /the Workspace has 65 commands and Scripts that run in a Command pod, and the most is 64/,
  );
  const long = script("soak", { pin: true, timeoutMs: (bounds.maxDeadlineSeconds - 299) * 1000 });
  assert.match(
    convergedConfigRefusals(config, walkOf([long])).join("\n"),
    /the script "soak" runs in a Command pod with a timeout of 604501 s, and the longest is 604500 s/,
  );
  assert.deepEqual(convergedConfigRefusals(config, walkOf([{ ...long, pin: false }])), []);
});

test("commands above a bound of the operator are refused before the ConfigMap is written (ADR-0068)", async () => {
  // The operator's file of the two bounds: its own test holds `checkCommands` equal to it.
  const bounds = JSON.parse(
    await readFile(new URL("../../operator/testdata/command-bounds.json", import.meta.url), "utf8"),
  ) as { maxCommands: number; maxDeadlineSeconds: number };
  const pinned = (n: number) => Array.from({ length: n }, (_, i) => plainCommand(`c${i}`, { pin: true }));
  const lasting = (seconds: number) =>
    ({ ...plainCommand("soak", { files: ["a"] }), timeoutMs: seconds * 1000 }) as CarriedEffect;
  const longest = bounds.maxDeadlineSeconds - 300;

  for (const effects of [pinned(bounds.maxCommands), [lasting(longest)]]) {
    const input = withCommands(effects);
    assert.deepEqual(convergedConfigRefusals(config, input.walk), []);
    assert.equal(Object.keys(commandsOf(input)!).length, effects.length);
  }
  // A command in the Sandbox has no pod, so neither bound applies to it.
  const live = { ...plainCommand("lint", {}), placement: "harness", timeoutMs: 1e9 } as CarriedEffect;
  assert.deepEqual(convergedConfigRefusals(config, withCommands([...pinned(bounds.maxCommands), live]).walk), []);

  for (const [effects, words] of [
    [pinned(bounds.maxCommands + 1), /workflow "ticket": the Workspace has 65 commands .* the most is 64/],
    [[lasting(longest + 1)], /workflow "ticket": the command "soak" .* 604501 s, and the longest is 604500 s/],
  ] as const) {
    const input = withCommands([...effects]);
    assert.match(convergedConfigRefusals(config, input.walk).join("\n"), words);
    assert.throws(() => convergedOf(input), words);
  }
});

test("a credentialed command that names a secret that the list does not hold is refused (ADR-0068)", () => {
  const input = fixtureInput();
  const bad = {
    ...input,
    walk: {
      ...input.walk,
      workspaces: [
        { workflow: "ticket", pod: { ...coder, effects: [command("deploy", ["nope"])] } },
        input.walk.workspaces[1]!,
      ],
    },
  };
  assert.throws(() => convergedOf(bad), /names the secret "nope"/);
});

test("the cluster's ranges: each node's pod range and each ServiceCIDR, many node ranges as one, and a refusal when one kind is not found", () => {
  const svc = [{ spec: { cidrs: ["10.96.0.0/16", "fd00:10:96::/112"] } }];
  assert.deepEqual(
    clusterCidrsOf(
      [
        { spec: { podCIDR: "10.244.0.0/24", podCIDRs: ["10.244.0.0/24", "fd00:10:244::/64"] } },
        { spec: { podCIDRs: ["10.244.1.0/24"] } },
      ],
      svc,
    ),
    ["10.96.0.0/16", "fd00:10:96:0:0:0:0:0/112", "10.244.0.0/24", "10.244.1.0/24", "fd00:10:244:0:0:0:0:0/64"],
    "the Service ranges first",
  );
  const many = Array.from({ length: 20 }, (_, i) => ({ spec: { podCIDRs: [`10.244.${i}.0/24`, 7, "nope"] } }));
  assert.deepEqual(
    clusterCidrsOf(many, svc),
    ["10.96.0.0/16", "fd00:10:96:0:0:0:0:0/112", "10.244.0.0/19"],
    "20 node ranges become the one range that holds them",
  );
  // 14 node ranges and two Service ranges fit the bound of 16: each stays as it is.
  const fits = Array.from({ length: 14 }, (_, i) => ({ spec: { podCIDRs: [`10.244.${i}.0/24`] } }));
  assert.equal(clusterCidrsOf(fits, svc).length, 16);
  assert.throws(() => clusterCidrsOf([{ spec: {} }], svc), /pod range/);
  assert.throws(() => clusterCidrsOf([{ spec: { podCIDR: "10.244.0.0/24" } }], []), /ServiceCIDR/);
});

test("a built User Container image that runs as root, or whose USER the kubelet cannot prove non-root, is refused at jr2 up, naming the line (ADR-0005)", () => {
  const userRef =
    "registry.local/jr2-demo/user-sshd@sha256:5555555555555555555555555555555555555555555555555555555555555555";
  const withUser = (user: string | undefined) =>
    fixtureInput({
      image: (image) =>
        image === userRef
          ? { ref: userRef, fallbackUser: user === "", ...(user !== undefined ? { user } : {}) }
          : { ref: image ?? "registry.local/jr2-demo/sandbox-default@sha256:" + "4".repeat(64), fallbackUser: false },
    });
  for (const [user, words] of [
    ["", /declares no USER, so it runs as root/],
    ["root", /USER root runs as root/],
    ["0:0", /USER 0:0 runs as root/],
    ["dev", /USER dev is a name/],
    // The group: root's, a name, a number above the range that a pod spec takes.
    ["1000:0", /USER 1000:0, and its group 0 is root's group/],
    ["1000:root", /USER 1000:root, and its group root is root's group/],
    ["1000:dev", /USER 1000:dev, and its group dev is a name/],
    ["1000:", /USER 1000:, which is not uid or uid:gid/],
    ["1000:2147483648", /USER 1000:2147483648, whose gid is above 2147483647/],
    ["2147483648", /USER 2147483648, whose uid is above 2147483647/],
    ["1000:1000:1000", /USER 1000:1000:1000, which is not uid or uid:gid/],
  ] as const) {
    assert.throws(
      () => convergedOf(withUser(user)),
      (err: Error) =>
        err instanceof ConvergedRefusal &&
        words.test(err.message) &&
        /User Container/.test(err.message) &&
        /ADR-0005/.test(err.message),
      `USER ${JSON.stringify(user)}`,
    );
  }
  assert.doesNotThrow(() => convergedOf(withUser("1000")));
  assert.doesNotThrow(() => convergedOf(withUser("1000:1000")));
  assert.doesNotThrow(() => convergedOf(withUser("2147483647:2147483647")));
  // A ref was never inspected: its USER is unknown here, and the provision judges it (ADR-0037).
  assert.doesNotThrow(() => convergedOf(withUser(undefined)));
});
