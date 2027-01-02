// Config surface tests (ADR-0019/0038/0051). `defineConfig` is an identity passthrough;
// `loadConfig` owns the ONE shape check — `git.credentials`, checked at runtime because an
// instance is zero-build and nothing typechecks its config before Node imports it. Repos are not
// here to resolve: a Machine names its own, by url, on its Repo Slots (ADR-0051).
//
// What is NOT here any more is the `images` contract. `jr2 up` builds every image it deploys and
// resolves every ref itself (ADR-0038), so there is no config seat for one — the published
// `<kitversion>` refs moved to the CLI's resolution layer and are pinned there
// (`packages/cli/test/build.test.ts`), where the not-a-kit-checkout branch actually reads them.
//
// A stale `images:` key in someone's committed config has NO runtime enforcement: deleting the type
// is the whole signal (a typecheck error at authoring time — `config-types.test.ts` holds
// `defineConfig` to it), and `loadConfig` deliberately gains no rejection pass for unknown keys —
// the ADR asks for the seat to be gone, not for a linter. The runtime check below is scoped to
// what the pass checks: the `git.credentials` entries.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KIT_VERSION,
  checkMetrics,
  checkTitles,
  checkTraces,
  defineConfig,
  gitTokenSecretName,
  isSshUrl,
  functionBounds,
  loadConfig,
  matchCredential,
  mcpTimeoutMs,
  serviceMonitorLabels,
} from "../../src/config/config.ts";

test("KIT_VERSION is the package's own version — npm version == image tag, one release train", () => {
  assert.match(KIT_VERSION, /^\d+\.\d+\.\d+/);
});

test("defineConfig is an identity passthrough — the whole config rides through untouched", () => {
  const config = defineConfig({
    git: { credentials: [{ match: "github.com/acme/", token: "GH_TOKEN" }] },
    registry: "reg.example.com/jr2",
    harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" } },
  });
  assert.deepEqual(config, {
    git: { credentials: [{ match: "github.com/acme/", token: "GH_TOKEN" }] },
    registry: "reg.example.com/jr2",
    harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" } },
  });
});

test("loadConfig hands the config back as written — nothing is resolved, and no file is no config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
  await writeFile(join(dir, "jr2.config.ts"), `export default { name: "myinst", registry: "reg" };\n`);
  assert.deepEqual(await loadConfig(dir), { name: "myinst", registry: "reg" });
  assert.equal(await loadConfig(await mkdtemp(join(tmpdir(), "jr2-config-"))), undefined);
});

// `git.credentials` (ADR-0051): matched by prefix on the Repo identity, the url's scheme picks the
// field, and the list is the fence a per-run url must pass.

test("matchCredential: a match is a prefix that ends where a path segment of the identity ends, so it covers no other org, Repo, host or port whose name starts with the same letters (ADR-0051)", () => {
  const covers = (identity: string, match: string) => matchCredential(identity, [{ match, token: "T" }]) !== undefined;
  for (const [identity, match, want] of [
    ["github.com/org/repo", "github.com/org/", true],
    ["github.com/org/repo", "github.com/org", true],
    ["github.com/org/repo", "github.com/org/repo", true],
    ["github.com/org/repo", "github.com", true],
    ["github.com/org-evil/repo", "github.com/org", false],
    ["github.com/org/repo-evil", "github.com/org/repo", false],
    ["git.example.com.attacker.tld/x", "git.example.com", false],
    ["git.example.com:2222/x", "git.example.com", false],
    ["github.com/org/repo", "", false],
  ] as const) {
    assert.equal(covers(identity, match), want, `${match} covers ${identity}`);
  }
  // The longest match that covers wins, and a longer prefix that does not cover is not a match.
  const list = [
    { match: "github.com/org", token: "ORG" },
    { match: "github.com/org-e", token: "EVIL" },
  ];
  assert.equal(matchCredential("github.com/org-evil/repo", list), undefined);
});

test("matchCredential: the longest matching prefix wins; `*` matches everything at length 0", () => {
  const list = [
    { match: "*", token: "ANY" },
    { match: "github.com/", token: "GH" },
    { match: "github.com/ourorg/", token: "ORG" },
  ];
  assert.equal(matchCredential("github.com/ourorg/app", list)?.token, "ORG");
  assert.equal(matchCredential("github.com/other/app", list)?.token, "GH");
  assert.equal(matchCredential("gitlab.com/x/y", list)?.token, "ANY");
  assert.equal(matchCredential("gitlab.com/x/y", list.slice(1)), undefined, "no entry → no match, the fence refuses");
});

test("matchCredential: a tie goes to the first entry in the list", () => {
  const list = [
    { match: "github.com/", token: "FIRST" },
    { match: "github.com/", sshKey: { secretRef: { name: "second" } } },
  ];
  assert.equal(matchCredential("github.com/a/b", list), list[0]);
});

test("gitTokenSecretName is deterministic in `match` — a redeploy finds its own Secret, two entries never share one", () => {
  assert.equal(gitTokenSecretName("github.com/"), gitTokenSecretName("github.com/"));
  assert.notEqual(gitTokenSecretName("github.com/"), gitTokenSecretName("*"));
  assert.match(gitTokenSecretName("*"), /^jr2-git-[0-9a-f]{8}$/);
});

test("isSshUrl: scp-style, ssh://, git+ssh:// — and nothing else", () => {
  assert.equal(isSshUrl("git@github.com:a/b.git"), true);
  assert.equal(isSshUrl("ssh://git@github.com/a/b"), true);
  assert.equal(isSshUrl("git+ssh://git@github.com/a/b"), true);
  assert.equal(isSshUrl("https://github.com/a/b"), false);
  assert.equal(isSshUrl("/srv/x"), false);
  assert.equal(isSshUrl("not a url"), false);
});

/** Load a config of `git`, with the names of the `secrets` list. */
async function loadGit(git: string, secrets: readonly string[] = []): ReturnType<typeof loadConfig> {
  const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
  const list = JSON.stringify(secrets.map((name) => ({ name })));
  await writeFile(join(d, "jr2.config.ts"), `export default { git: ${git}, secrets: ${list} };\n`);
  return loadConfig(d);
}

test("loadConfig passes git.credentials through and refuses a mis-shaped entry by index and field", async () => {
  const entries = [
    { match: "*", token: "GITHUB_TOKEN", sshKey: { secretRef: { name: "jr2-git-ssh" } } },
    { match: "github.com/" },
  ];
  const ok = await loadGit(`{ credentials: ${JSON.stringify(entries)} }`, ["GITHUB_TOKEN"]);
  assert.deepEqual(ok?.git, { credentials: entries });

  await assert.rejects(loadGit(`{ credentials: [{ match: "*" }, { token: "T" }] }`), /at git\.credentials\[1\]\.match/);
  await assert.rejects(loadGit(`{ credentials: [{ match: "" }] }`), /at git\.credentials\[0\]\.match/);
  await assert.rejects(loadGit(`{ credentials: [{ match: "*", token: 42 }] }`), /at git\.credentials\[0\]\.token/);
  await assert.rejects(loadGit(`{ credentials: [{ match: "*", name: "x" }] }`), /at git\.credentials\[0\]/);
  await assert.rejects(loadGit(`{ credentials: "*" }`), /at git\.credentials:/);
  await assert.rejects(loadGit(`[]`), /at git:/);
});

// A plain string names an entry of `secrets`, and a Kubernetes Secret is a reference: each mix of the
// two is refused with the line to write (ADR-0051).
test("git.credentials: a token names an entry of secrets, and a key is a secretRef, each refused with the line to write", async () => {
  await assert.rejects(
    loadGit(`{ credentials: [{ match: "*", token: "GITHUB_TOKEN" }] }`, ["OTHER"]),
    /at git\.credentials\[0\]\.token: "GITHUB_TOKEN" is not an entry of secrets — add it: secrets: \[\{ name: "GITHUB_TOKEN", value: process\.env\.GITHUB_TOKEN \}\], or with valueFrom: \{ secretKeyRef: \{ name, key \} \} in place of value \(ADR-0051\)/,
  );
  await assert.rejects(
    loadGit(`{ credentials: [{ match: "*", push: { token: "PUSH" } }] }`),
    /at git\.credentials\[0\]\.push\.token: "PUSH" is not an entry of secrets/,
  );
  await assert.rejects(
    loadGit(`{ credentials: [{ match: "*", token: { secretRef: { name: "github" } } }] }`),
    /at git\.credentials\[0\]\.token: token names an entry of secrets: write token: "<NAME>"/,
  );
  for (const [entry, at] of [
    [`sshKey: "deploy"`, "sshKey"],
    [`push: { sshKey: "deploy" }`, "push.sshKey"],
    [`sign: { sshKey: "deploy", name: "n", email: "e@x" }`, "sign.sshKey"],
    [`sign: { gpgKey: "deploy", name: "n", email: "e@x" }`, "sign.gpgKey"],
  ] as const) {
    await assert.rejects(loadGit(`{ credentials: [{ match: "*", ${entry} }] }`), (err: Error) => {
      const want = `at git.credentials[0].${at}: a key is a Kubernetes Secret, written { secretRef: { name: "deploy" } }`;
      assert.ok(err.message.includes(want), err.message);
      return true;
    });
  }
});

test("a git.credentials entry's push and sign fields (ADR-0051): one credential each, a signer named whole", async () => {
  const k = `{ secretRef: { name: "k" } }`;
  const ok =
    `{ credentials: [{ match: "github.com/acme/", token: "GH_READ", push: { sshKey: ${k} }, ` +
    `sign: { sshKey: ${k}, name: "jr2 bot", email: "bot@acme.test" } }, { match: "gitlab.com/", push: { token: "GL_PUSH" }, ` +
    `sign: { gpgKey: ${k}, name: "b", email: "b@x" } }] }`;
  assert.equal((await loadGit(ok, ["GH_READ", "GL_PUSH"]))?.git?.credentials?.length, 2);
  await assert.rejects(
    loadGit(`{ credentials: [{ match: "*", push: { sshKey: ${k}, token: "B" } }] }`),
    /at git\.credentials\[0\]\.push/,
  );
  await assert.rejects(loadGit(`{ credentials: [{ match: "*", push: {} }] }`), /at git\.credentials\[0\]\.push/);
  await assert.rejects(
    loadGit(`{ credentials: [{ match: "*", sign: { sshKey: ${k} } }] }`),
    /at git\.credentials\[0\]\.sign/,
  );
  await assert.rejects(
    loadGit(`{ credentials: [{ match: "*", sign: { sshKey: ${k}, gpgKey: ${k}, name: "n", email: "e" } }] }`),
    /at git\.credentials\[0\]\.sign/,
  );
});

test("harness.provider.secret names an entry of secrets, and a leftover apiKey is refused with the line to write (ADR-0059)", async () => {
  const load = async (provider: string, secrets = "[]") => {
    const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(
      join(d, "jr2.config.ts"),
      `export default { harness: { provider: ${provider} }, secrets: ${secrets} };\n`,
    );
    return loadConfig(d);
  };
  const reach = `id: "v", api: "openai-completions", baseUrl: "https://llm.lan/v1"`;
  // In-cluster the entry's value reads undefined: the name alone is checked.
  const ok = await load(`{ ${reach}, secret: "VLLM_KEY" }`, `[{ name: "VLLM_KEY", value: undefined }]`);
  assert.equal(ok?.harness?.provider?.secret, "VLLM_KEY");
  await assert.rejects(
    load(`{ ${reach}, secret: "VLLM_KEY" }`),
    /at harness\.provider\.secret: "VLLM_KEY" is not an entry of secrets — add it: .*\(ADR-0059\)/,
  );
  await assert.rejects(
    load(`{ ${reach}, secret: undefined, apiKey: undefined }`),
    /at harness\.provider\.apiKey: not a field — .*secret: "<NAME>"/,
  );
  await assert.rejects(
    load(`{ ${reach}, secret: 1 }`),
    /at harness\.provider\.secret: expected the name of an entry of secrets/,
  );
});

test("loadConfig checks secrets and harness.catalog by SHAPE — in-cluster, where .env reads undefined", async () => {
  const write = async (body: string) => {
    const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(join(d, "jr2.config.ts"), `export default ${body};\n`);
    return loadConfig(d);
  };
  // The Orchestrator evaluates the same file with no `.env`: a value reads undefined and a gateway
  // reads "". Both pass here — presence and every rule are `jr2 up`'s, host-side (ADR-0059).
  assert.deepEqual(
    await write(
      `{ secrets: [{ name: "ANTHROPIC_API_KEY", value: process.env.NOT_SET, paths: ["/v1/messages"] }], harness: { catalog: { anthropic: { baseUrl: process.env.NOT_SET ?? "" } } } }`,
    ),
    {
      secrets: [{ name: "ANTHROPIC_API_KEY", value: undefined, paths: ["/v1/messages"] }],
      harness: { catalog: { anthropic: { baseUrl: "" } } },
    },
  );
  await assert.rejects(
    () => write(`{ secrets: [{ name: "A", value: "x" }, { name: "B", hosts: "gw.example.com" }] }`),
    /at secrets\[1\]\.hosts: .*\(ADR-0059, ADR-0068\)/,
  );
  await assert.rejects(() => write(`{ secrets: [{ name: "A", valu: "x" }] }`), /at secrets\[0\]/);
  // A Held secret can state the one scheme that the Custodian swaps (ADR-0059); its rule is `jr2 up`'s.
  assert.deepEqual(
    await write(`{ secrets: [{ name: "A", value: "x", hosts: ["a.example.com"], scheme: "Splunk" }] }`),
    {
      secrets: [{ name: "A", value: "x", hosts: ["a.example.com"], scheme: "Splunk" }],
    },
  );
  await assert.rejects(
    () => write(`{ secrets: [{ name: "A", value: "x", scheme: 1 }] }`),
    /at secrets\[0\]\.scheme: .*scheme\?.*\(ADR-0059, ADR-0068\)/,
  );
  await assert.rejects(
    () => write(`{ secrets: [{ name: "A", valueFrom: { secretKeyRef: { name: "s" } } }] }`),
    /at secrets\[0\]\.valueFrom\.secretKeyRef\.key/,
  );
  await assert.rejects(
    () => write(`{ harness: { catalog: { anthropic: { url: "https://x" } } } }`),
    /at harness\.catalog\.anthropic/,
  );
  await assert.rejects(() => write(`{ secrets: {} }`), /at secrets: expected an array/);
});

test("loadConfig checks the rates of each model of harness.provider.models, by the path of the key", async () => {
  const write = async (rates: string) => {
    const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
    const provider = `{ id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1", models: { "Qwen/Qwen3-32B": { contextWindow: 32768, rates: ${rates} } } }`;
    await writeFile(join(d, "jr2.config.ts"), `export default { harness: { provider: ${provider} } };\n`);
    return loadConfig(d);
  };
  const loaded = await write(`{ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 }`);
  assert.deepEqual(loaded?.harness?.provider?.models?.["Qwen/Qwen3-32B"]?.rates, {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 0,
  });
  // The two cache rates are optional; input and output are not.
  assert.ok(await write(`{ input: 0, output: 0 }`));
  const at = /at harness\.provider\.models\.Qwen\/Qwen3-32B\.rates/;
  for (const [rates, path] of [
    [`{ input: -1, output: 15 }`, /\.rates\.input: expected a finite number of 0 or more/],
    [`{ input: 3, output: Infinity }`, /\.rates\.output: expected a finite number of 0 or more/],
    [`{ input: 3, output: NaN }`, /\.rates\.output: expected a finite number/],
    [`{ input: "3", output: 15 }`, /\.rates\.input: expected a finite number/],
    [`{ output: 15 }`, /\.rates\.input: expected a finite number/],
    [`{ input: 3, output: 15, cacheRead: -0.1 }`, /\.rates\.cacheRead: expected a finite number/],
    [`{ input: 3, output: 15, cache_read: 1 }`, /\.rates\.cache_read: not a rate/],
    [`3`, /\.rates: expected an object/],
    [`[3, 15]`, /\.rates: expected an object/],
  ] as const) {
    await assert.rejects(() => write(rates), at, rates);
    await assert.rejects(() => write(rates), path, rates);
  }
  // A model with no rates, and a provider with no models, load as before.
  const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
  await writeFile(
    join(d, "jr2.config.ts"),
    `export default { harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "http://x", models: { m: { maxTokens: 10 } } } } };\n`,
  );
  assert.ok(await loadConfig(d));
});

test("loadConfig refuses sandbox.resources beyond the two limits, and a mis-shaped priorityClasses, by field (ADR-0060)", async () => {
  const load = async (body: string) => {
    const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(join(d, "jr2.config.ts"), `export default ${body};\n`);
    return loadConfig(d);
  };
  assert.deepEqual(
    await load(
      `{ sandbox: { resources: { limits: { memory: "3Gi", cpu: "2" } } }, priorityClasses: { sandbox: "batch" } }`,
    ),
    { sandbox: { resources: { limits: { memory: "3Gi", cpu: "2" } } }, priorityClasses: { sandbox: "batch" } },
  );
  await assert.rejects(
    load(`{ sandbox: { resources: { requests: { memory: "1Gi" }, limits: {} } } }`),
    /at sandbox\.resources\.requests is not accepted/,
  );
  await assert.rejects(
    load(`{ sandbox: { resources: { limits: { memory: "2Gi", "nvidia.com/gpu": "1" } } } }`),
    /at sandbox\.resources\.limits\.nvidia\.com\/gpu is not accepted/,
  );
  await assert.rejects(
    load(`{ sandbox: { resources: { limits: { cpu: "fast" } } } }`),
    /sandbox\.resources\.limits\.cpu/,
  );
  await assert.rejects(load(`{ priorityClasses: { sandbox: "" } }`), /at priorityClasses\.sandbox/);
  await assert.rejects(load(`{ priorityClasses: { batch: "x" } }`), /at priorityClasses/);
});

test("loadConfig takes sandbox.nodeClasses, and refuses a class that holds more than a selection of nodes (ADR-0052)", async () => {
  const load = async (body: string) => {
    const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(join(d, "jr2.config.ts"), `export default ${body};\n`);
    return loadConfig(d);
  };
  const nodeClasses = {
    highmem: { nodeSelector: { pool: "highmem" }, tolerations: [{ operator: "Exists" }] },
    any: {},
  };
  assert.deepEqual(await load(JSON.stringify({ sandbox: { nodeClasses } })), { sandbox: { nodeClasses } });
  await assert.rejects(
    load(`{ sandbox: { nodeClasses: { big: { resources: { limits: { memory: "64Gi" } } } } } }`),
    /at sandbox\.nodeClasses\.big\.resources is not accepted — .*a Size is the Machine's, with workspace\(body, \{ resources \}\)/,
  );
  await assert.rejects(
    load(`{ sandbox: { nodeClasses: { big: { affinity: {} } } } }`),
    /at sandbox\.nodeClasses\.big\.affinity is not accepted/,
  );
  await assert.rejects(load(`{ sandbox: { nodeClasses: { big: "pool" } } }`), /at sandbox\.nodeClasses\.big: expected/);
  await assert.rejects(load(`{ sandbox: { nodeClasses: ["big"] } }`), /at sandbox\.nodeClasses: expected a map/);
});

test("loadConfig refuses sandbox.vsock with each value, and names jr2 cluster accept (ADR-0089)", async () => {
  const load = async (body: string) => {
    const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(join(d, "jr2.config.ts"), `export default ${body};\n`);
    return loadConfig(d);
  };
  for (const vsock of [`"isolated"`, `"no-listeners"`, `"warn"`, "true", "null"]) {
    await assert.rejects(
      load(`{ sandbox: { vsock: ${vsock} } }`),
      /jr2\.config\.ts at sandbox\.vsock is not accepted: .*Remove the key.*`jr2 cluster accept node-reach no-listeners`/,
    );
  }
});

// `callers` and `cors` (ADR-0078): checked at load, as `git.credentials` is, so a bad entry names
// its path rather than surfacing as a token that never works or an origin no browser sends.

test("loadConfig takes callers.tokens with scopes, and cors origins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
  const config = {
    callers: { tokens: { ci: { may: { start: ["triage"], read: "all" } } } },
    cors: ["https://ops.example.com", "http://localhost:5173"],
  };
  await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify(config)};\n`);
  assert.deepEqual(await loadConfig(dir), config);
});

test("loadConfig takes callers.issuers, each with its claims and its groups map", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
  const config = {
    callers: {
      issuers: [
        {
          issuer: "https://dex.example.com",
          audience: "jr2",
          jwks: "https://dex.example.com/keys",
          claims: { name: "sub", shown: "email", groups: "roles" },
          groups: {
            "jr2-ops": { start: "all", answer: "all" },
            "jr2-viewers": { read: ["triage"] },
            "release-managers": { answer: ["triage", { workflow: "deploy", gates: ["approve"] }] },
          },
          login: true,
        },
      ],
    },
  };
  await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify(config)};\n`);
  assert.deepEqual(await loadConfig(dir), config);
});

test("loadConfig refuses a bad callers entry, naming its path", async () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ tokens: { instance: { may: {} } } }, /at callers\.tokens\.instance: the name instance is the Instance token's/],
    [{ tokens: { CI: { may: {} } } }, /at callers\.tokens\.CI: a token name is lowercase/],
    [{ tokens: { "ci-": { may: { read: "all" } } } }, /at callers\.tokens\.ci-: .*ends with a letter or digit/],
    [{ tokens: { ci: { may: { write: "all" } } } }, /at callers\.tokens\.ci\.may/],
    [{ tokens: { ci: { may: { start: [] } } } }, /at callers\.tokens\.ci\.may\.start/],
    [{ tokens: { ci: {} } }, /at callers\.tokens\.ci\.may/],
    [
      { tokens: { ci: { may: { start: [{ workflow: "deploy", gates: ["approve"] }] } } } },
      /at callers\.tokens\.ci\.may\.start\.0: only "answer" can name single Gates; "start" names whole Workflows/,
    ],
    [
      { tokens: { ci: { may: { answer: [{ workflow: "deploy", gates: [] }] } } } },
      /at callers\.tokens\.ci\.may\.answer\.0\.gates: gates names at least one Gate/,
    ],
    [{ hooks: [] }, /at callers/],
    [
      { issuers: [{ issuer: "dex", audience: "jr2", groups: {} }] },
      /at callers\.issuers\.0\.issuer: the issuer is an http/,
    ],
    [{ issuers: [{ issuer: "https://dex.example.com", groups: {} }] }, /at callers\.issuers\.0\.audience/],
    [{ issuers: [{ issuer: "https://dex.example.com", audience: "jr2" }] }, /at callers\.issuers\.0\.groups/],
    [
      { issuers: [{ issuer: "https://dex.example.com", audience: "jr2", groups: {}, login: "yes" }] },
      /at callers\.issuers\.0\.login/,
    ],
    [
      { issuers: [{ issuer: "https://dex.example.com", audience: "jr2", groups: { ops: { write: "all" } } }] },
      /at callers\.issuers\.0\.groups\.ops/,
    ],
    [
      {
        issuers: [
          { issuer: "https://dex.example.com", audience: "a", groups: {} },
          { issuer: "https://dex.example.com", audience: "b", groups: {} },
        ],
      },
      /at callers\.issuers: two issuers have one issuer URL/,
    ],
  ];
  for (const [callers, expected] of cases) {
    const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify({ callers })};\n`);
    await assert.rejects(loadConfig(dir), expected, JSON.stringify(callers));
  }
});

test("loadConfig takes manifests as a folder or false, and refuses another value and the Instance folder itself (ADR-0019)", async () => {
  const load = async (manifests: unknown) => {
    const dir = await mkdtemp(join(tmpdir(), "jr2-config-manifests-"));
    await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify({ manifests })};\n`);
    return loadConfig(dir);
  };
  for (const ok of [false, "manifests", "deploy/prod", "../shared"]) assert.equal((await load(ok))?.manifests, ok);
  for (const bad of [true, "", ".", "./", "a/..", ["manifests"]]) {
    await assert.rejects(() => load(bad), /at manifests: .* is not a folder in the Instance folder/);
  }
});

test("loadConfig refuses a cors entry that is not an origin", async () => {
  for (const entry of ["https://ops.example.com/", "https://ops.example.com/app", "ops.example.com", "*"]) {
    const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify({ cors: [entry] })};\n`);
    await assert.rejects(loadConfig(dir), /at cors\[0\]: .* is not an origin/, entry);
  }
});

// `hooks` (ADR-0078): each entry is a Hook that a kind's constructor made, under a name of the Caller
// name's form, and one kind id is one kind. The config imports the kind by its file here, because a
// temp folder resolves no package.
const KIND = (name: string): string => new URL(`../../src/hook-kinds/${name}.ts`, import.meta.url).href;

test("loadConfig takes hooks that a kind made, and refuses a bad name, a value no kind made, and two kinds of one id", async () => {
  const write = async (body: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(
      join(dir, "jr2.config.ts"),
      `import { gitlab } from ${JSON.stringify(KIND("gitlab"))};\n` +
        `import { defineHookKind } from ${JSON.stringify(KIND("index"))};\n` +
        `const other = defineHookKind({ api: 1, id: "gitlab", events: {}, verify: { token: { header: "x-t" } }, read: () => ({ key: "k", id: "i", payload: {} }) });\n` +
        `export default { hooks: ${body} };\n`,
    );
    return dir;
  };
  const ok = await loadConfig(
    await write(`{ lab: gitlab({ secret: { secret: "GL" }, may: { answer: ["review"] } }) }`),
  );
  assert.deepEqual(Object.keys(ok?.hooks ?? {}), ["lab"]);
  await assert.rejects(
    loadConfig(await write(`{ Lab: gitlab({ secret: { secret: "GL" } }) }`)),
    /at hooks\.Lab: a Hook's name is lowercase/,
  );
  await assert.rejects(loadConfig(await write(`{ lab: { secret: "GL" } }`)), /at hooks\.lab: not a Hook/);
  await assert.rejects(
    loadConfig(await write(`{ a: gitlab({ secret: { secret: "GL" } }), b: other({ secret: { secret: "X" } }) }`)),
    /at hooks: two different Hook kinds have the id gitlab/,
  );
});

// The `mcp` block (ADR-0079): checked at load, as `cors` is, so a bad entry names its path. The url
// is `jr2 up`'s, host-side: in-cluster it reads `.env`, which is absent.
async function loadMcp(mcp: unknown, secrets: unknown[] = [{ name: "SLACK_TOKEN" }]) {
  const dir = await mkdtemp(join(tmpdir(), "jr2-config-mcp-"));
  await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify({ secrets, mcp })};\n`);
  return await loadConfig(dir);
}

test("loadConfig takes a remote and a stdio MCP server, an empty url included (in-cluster .env)", async () => {
  const config = await loadMcp({
    "slack-acme": { url: "https://mcp.slack.example/mcp", secret: "SLACK_TOKEN", timeout: "90s" },
    notes: { command: "notes-mcp", args: ["--root", "/work"] },
    open: { url: "" },
  });
  assert.deepEqual(Object.keys(config?.mcp ?? {}), ["slack-acme", "notes", "open"]);
});

test("loadConfig refuses the reserved name jr2, a bad name, a bad shape, an unknown secret and a bad timeout", async () => {
  await assert.rejects(loadMcp({ jr2: { url: "https://x.example" } }), /at mcp\.jr2: the server name jr2 is reserved/);
  for (const name of ["Slack", "slack_acme", "1slack", "slack.acme"]) {
    await assert.rejects(loadMcp({ [name]: { url: "https://x.example" } }), /a server name is lowercase/, name);
  }
  await assert.rejects(loadMcp({ a: { url: "https://x.example", command: "x" } }), /at mcp\.a/);
  await assert.rejects(loadMcp({ a: { command: "x", args: "--y" } }), /at mcp\.a\.args: .*stdio server/);
  await assert.rejects(loadMcp({ a: { url: "https://x.example", tools: ["x"] } }), /at mcp\.a: .*remote server/);
  await assert.rejects(
    loadMcp({ a: { url: "https://x.example", secret: "NOPE" } }),
    /at mcp\.a\.secret: "NOPE" is not an entry of secrets — add it: secrets: \[\{ name: "NOPE"/,
  );
  for (const timeout of ["60", "0s", "-1m", "1d"]) {
    await assert.rejects(loadMcp({ a: { url: "https://x.example", timeout } }), /a timeout is a positive duration/);
  }
  await assert.rejects(loadMcp([]), /at mcp: expected an object keyed by server name/);
});

test("an MCP server's timeout resolves to milliseconds, 60 s by default", () => {
  assert.equal(mcpTimeoutMs(undefined), 60_000);
  assert.equal(mcpTimeoutMs("90s"), 90_000);
  assert.equal(mcpTimeoutMs("2m"), 120_000);
  assert.equal(mcpTimeoutMs("1h"), 3_600_000);
  assert.equal(mcpTimeoutMs("0s"), undefined);
  assert.equal(mcpTimeoutMs("0.0004s"), undefined, "rounds to 0 ms, which the Harness refuses");
  assert.equal(mcpTimeoutMs("0.001s"), 1);
});

test("loadConfig checks metrics (ADR-0087): serviceMonitor is a boolean or { labels }, each label one that Kubernetes accepts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
  const config = { metrics: { serviceMonitor: { labels: { release: "prometheus", "example.com/team": "" } } } };
  await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify(config)};\n`);
  assert.deepEqual(await loadConfig(dir), config);
  const bad = await mkdtemp(join(tmpdir(), "jr2-config-"));
  await writeFile(join(bad, "jr2.config.ts"), `export default ${JSON.stringify({ metrics: { monitor: true } })};\n`);
  await assert.rejects(
    loadConfig(bad),
    /jr2\.config\.ts at metrics\.monitor: not a field — metrics is \{ serviceMonitor/,
  );

  for (const ok of [{}, { serviceMonitor: true }, { serviceMonitor: false }, { serviceMonitor: { labels: {} } }]) {
    checkMetrics(ok, "f");
  }
  const refused: Array<[unknown, RegExp]> = [
    [true, /f at metrics: expected an object/],
    [[], /f at metrics: expected an object/],
    [{ serviceMonitor: "yes" }, /f at metrics\.serviceMonitor: expected true, false or \{ labels \}/],
    [{ serviceMonitor: { labels: { a: "b" }, port: 1 } }, /f at metrics\.serviceMonitor\.port: not a field/],
    [{ serviceMonitor: {} }, /f at metrics\.serviceMonitor\.labels: expected an object/],
    [{ serviceMonitor: { labels: ["release"] } }, /f at metrics\.serviceMonitor\.labels: expected an object/],
    [{ serviceMonitor: { labels: { "-release": "x" } } }, /"-release" is not a label key: its name is not 1 to 63/],
    [{ serviceMonitor: { labels: { ["a".repeat(64)]: "x" } } }, /is not a label key: its name is not 1 to 63/],
    [
      { serviceMonitor: { labels: { "Example.com/team": "x" } } },
      /is not a label key: its prefix is not a DNS subdomain/,
    ],
    [{ serviceMonitor: { labels: { "/team": "x" } } }, /is not a label key: its prefix is not a DNS subdomain/],
    [
      { serviceMonitor: { labels: { "jr2.dev/instance": "x" } } },
      /at metrics\.serviceMonitor\.labels: "jr2\.dev\/instance" is a key that jr2 writes on its ServiceMonitors; use another key/,
    ],
    [
      { serviceMonitor: { labels: { "app.kubernetes.io/managed-by": "helm" } } },
      /"app\.kubernetes\.io\/managed-by" is a key that jr2 writes on its ServiceMonitors; use another key/,
    ],
    [
      { serviceMonitor: { labels: { release: "prom etheus" } } },
      /at metrics\.serviceMonitor\.labels\.release: "prom etheus" is not a label value/,
    ],
    [{ serviceMonitor: { labels: { release: "x".repeat(64) } } }, /is not a label value/],
    [
      { serviceMonitor: { labels: { release: 1 } } },
      /at metrics\.serviceMonitor\.labels\.release: 1 is not a label value/,
    ],
  ];
  for (const [metrics, expected] of refused) {
    assert.throws(() => checkMetrics(metrics, "f"), expected, JSON.stringify(metrics));
  }
});

test("loadConfig checks traces (ADR-0087): endpoint is a literal http: or https: URL with no credential, query or fragment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
  const config = { traces: { endpoint: "http://tempo.monitoring:4318" } };
  await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify(config)};\n`);
  assert.deepEqual(await loadConfig(dir), config);
  // In the pod, an endpoint that reads `.env` is absent: the load refuses it, and says why.
  const bad = await mkdtemp(join(tmpdir(), "jr2-config-"));
  await writeFile(
    join(bad, "jr2.config.ts"),
    `export default { traces: { endpoint: process.env.JR2_NO_SUCH_VAR } };\n`,
  );
  await assert.rejects(
    loadConfig(bad),
    /jr2\.config\.ts at traces\.endpoint: expected a URL, got undefined — the Orchestrator reads this file in its pod with no \.env/,
  );

  for (const ok of [
    { endpoint: "http://traces" },
    { endpoint: "https://otlp.example.com/v1/traces" },
    { endpoint: "http://alloy:4318/otlp/" },
  ]) {
    checkTraces(ok, "f");
  }
  const refused: Array<[unknown, RegExp]> = [
    [true, /f at traces: expected an object/],
    [[], /f at traces: expected an object/],
    [{}, /f at traces\.endpoint: expected a URL, got undefined/],
    [{ endpoint: "" }, /f at traces\.endpoint: expected a URL, got ""/],
    [{ endpoint: 4318 }, /f at traces\.endpoint: expected a URL, got number/],
    [{ endpoint: "http://c", headers: { authorization: "x" } }, /f at traces\.headers: not a field/],
    [{ endpoint: "tempo:4318" }, /is not an http: or https: URL/],
    [{ endpoint: "grpc://tempo:4317" }, /is not an http: or https: URL/],
    [{ endpoint: "not a url" }, /f at traces\.endpoint: "not a url" is not a URL/],
    [{ endpoint: "http://u:p@tempo:4318" }, /has a user or a password; jr2 sends no credential/],
    [{ endpoint: "http://tempo:4318/?x=1" }, /has a query or a fragment/],
    [{ endpoint: "http://tempo:4318/#x" }, /has a query or a fragment/],
    [{ endpoint: "http://tempo:4318/?" }, /has a query or a fragment/],
    // A port to which fetch never connects: each POST would fail for the life of the process.
    [{ endpoint: "http://collector:6000" }, /port 6000 is a port to which fetch never connects/],
    [{ endpoint: "https://collector:10080/otlp" }, /port 10080 is a port to which fetch never connects/],
  ];
  for (const [traces, expected] of refused) {
    assert.throws(() => checkTraces(traces, "f"), expected, JSON.stringify(traces));
  }
});

test("loadConfig checks titles (ADR-0031): one model, as <provider>/<modelId>", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-config-"));
  const config = { titles: { model: "vllm/org/qwen4-35b" } };
  await writeFile(join(dir, "jr2.config.ts"), `export default ${JSON.stringify(config)};\n`);
  assert.deepEqual(await loadConfig(dir), config);
  await writeFile(join(dir, "jr2.config.ts"), `export default { titles: { model: "" } };\n`);
  for (const [titles, expected] of [
    ["vllm/qwen", /f at titles: expected an object/],
    [[], /f at titles: expected an object/],
    [{}, /f at titles\.model: undefined is not a <provider>\/<modelId>/],
    [{ model: "qwen" }, /f at titles\.model: "qwen" is not a <provider>\/<modelId>/],
    [{ model: "vllm/" }, /is not a <provider>\/<modelId>/],
    [{ model: "vllm/q", prompt: "x" }, /f at titles\.prompt: not a field/],
  ] as Array<[unknown, RegExp]>) {
    assert.throws(() => checkTitles(titles, "f"), expected, JSON.stringify(titles));
  }
});

test("serviceMonitorLabels: undefined when the config asks for no ServiceMonitor, else its labels (ADR-0087)", () => {
  assert.equal(serviceMonitorLabels(undefined), undefined);
  assert.equal(serviceMonitorLabels({}), undefined);
  assert.equal(serviceMonitorLabels({ serviceMonitor: false }), undefined);
  assert.deepEqual(serviceMonitorLabels({ serviceMonitor: true }), {});
  assert.deepEqual(serviceMonitorLabels({ serviceMonitor: { labels: { release: "prometheus" } } }), {
    release: "prometheus",
  });
});

test("functions: loadConfig refuses a value that is no whole number, and functionBounds gives each default (ADR-0090)", async () => {
  const load = async (body: string) => {
    const d = await mkdtemp(join(tmpdir(), "jr2-config-"));
    await writeFile(join(d, "jr2.config.ts"), `export default ${body};\n`);
    return loadConfig(d);
  };
  const refused: Array<[string, RegExp]> = [
    ["[]", /at functions: expected an object/],
    ["{ maxPods: 1 }", /at functions\.maxPods: not a field/],
    ["{ maxQueryPods: 0 }", /at functions\.maxQueryPods: 0 is not a whole number of 1 or more/],
    ['{ maxQueryPods: "16" }', /at functions\.maxQueryPods: "16" is not a whole number/],
    ["{ queryPodStartsPerSecond: 0.5 }", /at functions\.queryPodStartsPerSecond: 0\.5 is not a whole number of 1/],
    ["{ readyScriptPods: -1 }", /at functions\.readyScriptPods: -1 is not a whole number of 0 or more/],
    ["{ readyScriptPods: 257 }", /at functions\.readyScriptPods: 257 is above 256/],
    ["{ readyScriptPods: { nodeClasses: { big: 257 } } }", /readyScriptPods\.nodeClasses\.big: 257 is above 256/],
    ["{ readyScriptPods: { size: 1 } }", /at functions\.readyScriptPods\.size: not a field/],
    ["{ readyScriptPods: { nodeClasses: { big: 1.5 } } }", /readyScriptPods\.nodeClasses\.big: 1\.5 is not a whole/],
    [
      "{ readyScriptPods: { nodeClasses: { other: 1 } } }",
      /nodeClasses\.other: sandbox\.nodeClasses has no Node class/,
    ],
  ];
  for (const [functions, expected] of refused) {
    await assert.rejects(load(`{ sandbox: { nodeClasses: { big: {} } }, functions: ${functions} }`), expected);
  }
  const taken = await load(
    "{ sandbox: { nodeClasses: { big: {} } }, functions: { readyScriptPods: { default: 2, nodeClasses: { big: 0 } } } }",
  );
  const bounds = functionBounds(taken!.functions);
  assert.deepEqual(
    [bounds.readyScriptPods(), bounds.readyScriptPods("big"), bounds.readyScriptPods("toString")],
    [2, 0, 2],
  );
  assert.deepEqual([bounds.maxQueryPods, bounds.queryPodStartsPerSecond], [16, 2]);
  assert.equal(functionBounds(undefined).readyScriptPods("big"), 1);
  assert.equal(functionBounds({ readyScriptPods: 0 }).readyScriptPods(), 0);
});
