// Held secrets (ADR-0059): `heldSecretsOf`, the one function every refusal lives in — R1 to R13,
// each with the config path it names, and never a value in a message — plus the defaults it
// resolves (a known model key's host, from the catalog or from the table, and the host of an endpoint
// that names its secret), the three `hosts` forms, and the Stand-in itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { JR2Config } from "../../src/config/config.ts";
import { MODEL_KEYS } from "../../src/config/model-keys.ts";
import { HARNESS_ENV_SECRET, SANDBOX_ENV_SECRET } from "../../src/config/names.ts";
import {
  heldSecretsOf,
  leafStem,
  MECHANISM_ENV,
  parseTarget,
  isProxyEnv,
  PROXY_ENV,
  LOADER_ENV,
  CONTAINER_ENV,
  RESERVED_HELD_ENV,
  KIT_PREFIX,
  KIT_SANDBOX_SECRET_SUFFIXES,
  VALUE_FROM_KINDS,
  standIn,
  type HeldLookups,
} from "../../src/config/held-secrets.ts";

const SECRET = "sk-very-secret-value";

/** The rules over a config whose every entry some pod claims — what these tests are about. Which pod claims which name is secret-placement.ts's (its own tests). */
function rules(config: JR2Config, lookups?: HeldLookups) {
  const claimed = new Set((config.secrets ?? []).map((s) => s.name));
  return heldSecretsOf(config, claimed, lookups);
}

/** Run the rules, and on a refusal hand back the message — asserting it names no value. */
function refusal(config: JR2Config, lookups?: HeldLookups): string {
  try {
    rules(config, lookups);
  } catch (err) {
    const message = (err as Error).message;
    assert.ok(!message.includes(SECRET), `a refusal names no value: ${message}`);
    return message;
  }
  throw new Error("expected a refusal");
}

const held = (entry: Record<string, unknown>, extra: JR2Config["harness"] = {}): JR2Config => ({
  secrets: [{ name: "GATEWAY_KEY", value: SECRET, hosts: ["gw.example.com"], ...entry } as never],
  harness: { ...extra },
});

test("the Stand-in: deterministic, public, per name, and never an Anthropic OAuth shape", () => {
  assert.equal(standIn("ANTHROPIC_API_KEY"), "jr2-held-ANTHROPIC_API_KEY");
  assert.notEqual(standIn("A"), standIn("B"));
  assert.match(standIn("VLLM_API_KEY"), /^[A-Za-z0-9_-]+$/);
  assert.ok(!standIn("ANTHROPIC_OAUTH_TOKEN").includes("sk-ant-oat"));
});

test("a literal is normalized: hosts parsed, the leaf stem derived, default headers, the value kept host-side", () => {
  const { manifest, values, warnings } = rules(held({ paths: ["/v1/messages"] }));
  assert.deepEqual(manifest, {
    version: 1,
    secrets: [
      {
        name: "GATEWAY_KEY",
        source: { kind: "literal" },
        hosts: [{ host: "gw.example.com", port: 443, leaf: leafStem("gw.example.com", 443) }],
        headers: ["authorization", "x-api-key", "x-goog-api-key", "api-key"],
        paths: ["/v1/messages"],
      },
    ],
  });
  assert.deepEqual(values, { GATEWAY_KEY: SECRET });
  assert.ok(!JSON.stringify(manifest).includes(SECRET), "the manifest holds no value");
  assert.deepEqual(warnings, []);
});

test("the three hosts forms, and IP literals — IPv6 compressed and unbracketed", () => {
  assert.deepEqual(parseTarget("x", "api.example.com"), { host: "api.example.com", port: 443 });
  assert.deepEqual(parseTarget("x", "API.Example.com.:8443"), { host: "api.example.com", port: 8443 });
  assert.deepEqual(parseTarget("x", "https://litellm.corp.example/v1/messages"), {
    host: "litellm.corp.example",
    port: 443,
  });
  assert.deepEqual(parseTarget("x", "https://10.0.0.5:8000/v1"), { host: "10.0.0.5", port: 8000 });
  assert.deepEqual(parseTarget("x", "[fd00:0::1]:9443"), { host: "fd00::1", port: 9443 });
  assert.deepEqual(parseTarget("x", "fd00::1"), { host: "fd00::1", port: 443 });
});

test("the secret of harness.provider: bound to the custom provider's own host and port, in authorization alone", () => {
  const provider = { id: "vllm", api: "openai-completions", baseUrl: "https://llm.lan:8000/v1" };
  const secrets = [{ name: "VLLM_KEY", value: SECRET }];
  const { manifest, values } = rules({ secrets, harness: { provider: { ...provider, secret: "VLLM_KEY" } } });
  assert.deepEqual(
    manifest.secrets.map((s) => [s.name, s.hosts.map((h) => `${h.host}:${h.port}`), s.headers]),
    [["VLLM_KEY", ["llm.lan:8000"], ["authorization"]]],
  );
  assert.deepEqual(values, { VLLM_KEY: SECRET });
  // No secret, nothing held — the keyless endpoint is still keyless.
  assert.deepEqual(
    rules({ harness: { provider: { ...provider, baseUrl: "http://llm.lan/v1" } } }).manifest.secrets,
    [],
  );
  // The entry's own binding must cover each call to the endpoint.
  const bound = (binding: object): JR2Config => ({
    secrets: [{ name: "VLLM_KEY", value: SECRET, hosts: ["llm.lan:8000"], ...binding }],
    harness: { provider: { ...provider, secret: "VLLM_KEY" } },
  });
  assert.equal(rules(bound({ paths: ["/v1/chat/completions"] })).manifest.secrets.length, 1);
  assert.match(
    refusal(bound({ paths: ["/v2"] })),
    /^secrets\[0\]\.paths does not cover \/v1\/chat\/completions, the path of each call to harness\.provider\.baseUrl/,
  );
  assert.match(
    refusal(bound({ hosts: ["other.lan"] })),
    /^secrets\[0\]\.hosts leaves out llm\.lan:8000, the host of harness\.provider\.baseUrl, whose secret VLLM_KEY is/,
  );
  assert.match(
    refusal(bound({ headers: ["x-api-key"] })),
    /^secrets\[0\]\.headers leaves out "authorization", where the Harness sends the Stand-in of VLLM_KEY to harness\.provider\.baseUrl/,
  );
});

test("a known model key with no hosts goes where its provider's calls go: the catalog override, else the table", () => {
  const table = rules({ secrets: [{ name: "ANTHROPIC_API_KEY", value: SECRET }] });
  assert.deepEqual(
    table.manifest.secrets[0]!.hosts.map((h) => h.host),
    ["api.anthropic.com"],
  );

  const gateway = rules({
    secrets: [{ name: "ANTHROPIC_API_KEY", value: SECRET, paths: ["/v1/messages"] }],
    harness: { catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } },
  });
  assert.deepEqual(gateway.manifest.secrets[0]!.hosts, [
    { host: "litellm.corp.example", port: 443, leaf: leafStem("litellm.corp.example", 443) },
  ]);

  // An explicit hosts wins over both.
  const explicit = rules({
    secrets: [{ name: "ANTHROPIC_API_KEY", value: SECRET, hosts: ["litellm.corp.example", "backup.corp.example"] }],
    harness: { catalog: { anthropic: { baseUrl: "https://litellm.corp.example" } } },
  });
  assert.deepEqual(
    explicit.manifest.secrets[0]!.hosts.map((h) => h.host),
    ["litellm.corp.example", "backup.corp.example"],
  );
});

test("R1: a known model key in harness.env — value or valueFrom — is refused with the secrets line", () => {
  assert.match(
    refusal({ harness: { env: [{ name: "ANTHROPIC_API_KEY", value: SECRET }] } }),
    /^harness\.env\[0\] sets ANTHROPIC_API_KEY.*secrets: \[\{ name: "ANTHROPIC_API_KEY", value: process\.env\.ANTHROPIC_API_KEY \}\]/,
  );
  assert.match(
    refusal({
      harness: { env: [{ name: "OPENAI_API_KEY", valueFrom: { secretKeyRef: { name: "team", key: "openai" } } }] },
    }),
    /valueFrom: \{ secretKeyRef: \{ name: "team", key: "openai" \} \}/,
  );
});

test("R1: an envFrom Secret or ConfigMap whose key NAMES include a model key is refused", () => {
  const envFromKeys = new Map([
    ["secret/team", ["GEMINI_API_KEY", "OTHER"]],
    ["configmap/settings", ["LOG_LEVEL"]],
  ]);
  assert.match(
    refusal(
      { harness: { envFrom: [{ configMapRef: { name: "settings" } }, { secretRef: { name: "team" } }] } },
      { envFromKeys },
    ),
    /^harness\.envFrom\[1\] loads Secret "team", which carries GEMINI_API_KEY/,
  );
  // A prefix makes the env var name: `API_KEY` under `ANTHROPIC_` is ANTHROPIC_API_KEY.
  assert.match(
    refusal(
      { harness: { envFrom: [{ prefix: "ANTHROPIC_", secretRef: { name: "plain" } }] } },
      { envFromKeys: new Map([["secret/plain", ["API_KEY"]]]) },
    ),
    /carries ANTHROPIC_API_KEY/,
  );
});

// ADR-0076: the Harness's start takes jr2's own names from jr2 alone, and refuses an envFrom key
// that starts with JR2_. `jr2 up` refuses both before anything starts.
test("a JR2_ name in harness.env, or a JR2_ key that harness.envFrom loads, is refused (ADR-0076)", () => {
  for (const name of ["JR2_MENU_ONLY", "JR2_START_ENV", "JR2_CONFINER"]) {
    assert.match(
      refusal({ harness: { env: [{ name, value: "1" }] } }),
      new RegExp(`^harness\\.env\\[0\\] sets ${name}: JR2_ names are jr2's own`),
    );
  }
  assert.match(
    refusal(
      { harness: { envFrom: [{ secretRef: { name: "shared" } }] } },
      { envFromKeys: new Map([["secret/shared", ["LOG_LEVEL", "JR2_MENU_ONLY"]]]) },
    ),
    /^harness\.envFrom\[0\] loads Secret "shared", which carries JR2_MENU_ONLY/,
  );
  assert.match(
    refusal(
      { harness: { envFrom: [{ prefix: "JR2_", configMapRef: { name: "c" } }] } },
      { envFromKeys: new Map([["configmap/c", ["X"]]]) },
    ),
    /^harness\.envFrom\[0\]\.prefix JR2_ makes names of jr2's own/,
  );
});

test("warn, never refuse: a signing credential in harness.env names the gateway as the fix", () => {
  const { warnings } = rules({ harness: { env: [{ name: "AWS_SECRET_ACCESS_KEY", value: SECRET }] } });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /AWS_SECRET_ACCESS_KEY.*cannot be held.*gateway/);
  assert.ok(!warnings[0]!.includes(SECRET));
});

test("R2: the kit's names are not a held secret's to take", () => {
  for (const name of [
    "JR2_PROVIDER_API_KEY",
    "JR2_ANYTHING",
    "HTTPS_PROXY",
    "no_proxy",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
  ]) {
    assert.match(refusal(held({ name })), /^secrets\[0\]\.name .* is the kit's|not an env var name/);
  }
  assert.match(refusal(held({ name: "lower_case" })), /not an env var name/);
});

// The TSDoc of `SecretEntry.name` is the source of the Reference page (ADR-0072): the R2 refusal
// that it quotes is the refusal that `jr2 up` gives.
test("R2: the TSDoc of secrets[].name quotes the refusal that jr2 up gives", async () => {
  const source = await readFile(new URL("../../src/config/config.ts", import.meta.url), "utf8");
  const quoted = /`(secrets\[<i>\]\.name <NAME> is the kit's[^`]*)`/.exec(source)?.[1];
  assert.ok(quoted, "config.ts quotes the R2 refusal");
  const message = refusal(held({ name: "HTTPS_PROXY" }));
  assert.ok(
    message.startsWith(quoted.replace("<i>", "0").replace("<NAME>", "HTTPS_PROXY")),
    `the TSDoc quotes:\n  ${quoted}\njr2 up gives:\n  ${message}`,
  );
});

// packages/operator/testdata/reserved-env.json is the one table of jr2's own env names: the operator's
// converge and the Harness check their lists against it too, so a name that one refuses and
// another lets through cannot come unseen (ADR-0059, ADR-0084).
type ReservedEnvTable = { names: Array<{ name: string; role: string }> };
async function reservedEnvTable(): Promise<ReservedEnvTable & { of: (...roles: string[]) => string[] }> {
  const table = JSON.parse(
    await readFile(new URL("../../../operator/testdata/reserved-env.json", import.meta.url), "utf8"),
  ) as ReservedEnvTable;
  const of = (...roles: string[]) =>
    table.names
      .filter((n) => roles.includes(n.role))
      .map((n) => n.name)
      .sort();
  return { ...table, of };
}

test("the lists of the kit's env names are the table's: R2 refuses each name, harness.env the trust and proxy names (ADR-0059)", async () => {
  const table = await reservedEnvTable();
  assert.deepEqual([...MECHANISM_ENV].sort(), table.of("trust"));
  assert.deepEqual([...PROXY_ENV].sort(), table.of("proxy"));
  assert.deepEqual([...RESERVED_HELD_ENV].sort(), table.of("trust", "proxy", "loader", "container", "domain"));
  for (const { name } of table.names) {
    assert.match(refusal(held({ name })), new RegExp(`^secrets\\[0\\]\\.name ${name} is the kit's`), name);
  }
  for (const name of table.of("trust", "proxy")) {
    assert.match(
      refusal({ harness: { env: [{ name, value: "/x" }] } }),
      new RegExp(`^harness\\.env\\[0\\] sets ${name},`),
      name,
    );
  }
  // A proxy name is refused in any ASCII case: programs read these names in more than one case.
  for (const name of table.of("proxy")) {
    const mixed = name[0] + name.slice(1).toLowerCase();
    for (const form of [name.toLowerCase(), mixed]) {
      assert.equal(isProxyEnv(form), true, form);
      assert.match(
        refusal({ harness: { env: [{ name: form, value: "http://p" }] } }),
        new RegExp(`^harness\\.env\\[0\\] sets ${form}, a proxy variable, and the Harness has no proxy`),
        form,
      );
      // A held secret's name has no lower-case letter at all ([A-Z_][A-Z0-9_]*).
      assert.match(refusal(held({ name: form })), /is not an env var name/, form);
    }
  }
  // The fold is of the proxy names alone, and of ASCII alone: `ſ` (U+017F) is not `S`.
  for (const name of ["HTTPS_PROXY_2", "MY_HTTPS_PROXY", "HTTPſ_PROXY"]) assert.equal(isProxyEnv(name), false, name);
  rules({ harness: { env: [{ name: "Ssl_Cert_File", value: "/x" }] } });
  // harness.env reaches the Harness alone (ADR-0076): it refuses a loader variable, HOME and PATH,
  // and may set the Sandbox's other own names, such as TMPDIR, which it never reaches.
  assert.deepEqual([...LOADER_ENV].sort(), table.of("loader"));
  for (const name of [...table.of("loader"), "HOME", "PATH"]) {
    assert.match(
      refusal({ harness: { env: [{ name, value: "/x" }] } }),
      new RegExp(`^harness\\.env\\[0\\] sets ${name},`),
      name,
    );
  }
  for (const name of table
    .of("container", "domain")
    .filter((n) => !n.startsWith("JR2_") && n !== "HOME" && n !== "PATH")) {
    rules({ harness: { env: [{ name, value: "/x" }] } });
  }
});

// ADR-0059, ADR-0076: a key of a Secret or a ConfigMap that harness.envFrom loads is an env name of
// the Harness container, so it takes the name rules of harness.env, as the kubelet writes it
// (`prefix` first). A prefix that starts with JR2_ makes each key a name of jr2's.
test("each key that harness.envFrom loads takes the name rules of harness.env (ADR-0059, ADR-0076)", async () => {
  const table = await reservedEnvTable();
  for (const key of [...table.of("trust", "proxy", "loader"), "HOME", "PATH", "https_proxy"]) {
    assert.match(
      refusal(
        { harness: { envFrom: [{ configMapRef: { name: "c" } }] } },
        { envFromKeys: new Map([["configmap/c", ["LOG_LEVEL", key]]]) },
      ),
      new RegExp(`^harness\\.envFrom\\[0\\] loads ConfigMap "c", which carries ${key},`),
      key,
    );
  }
  assert.match(
    refusal({ harness: { envFrom: [{ prefix: "JR2_", secretRef: { name: "empty" } }] } }, { envFromKeys: new Map() }),
    /^harness\.envFrom\[0\]\.prefix JR2_ makes names of jr2's own/,
  );
  assert.equal(
    rules(
      { harness: { envFrom: [{ configMapRef: { name: "c" } }] } },
      { envFromKeys: new Map([["configmap/c", ["TMPDIR", "OMP_NUM_THREADS", "LOG_LEVEL"]]]) },
    ).manifest.secrets.length,
    0,
  );
});

test("R3: one name held twice, or held and set by harness.env", () => {
  assert.match(
    refusal({
      secrets: [
        { name: "K", value: SECRET, hosts: ["a.example"] },
        { name: "K", value: SECRET, hosts: ["b.example"] },
      ],
    }),
    /secrets\[1\]\.name K is held twice/,
  );
  assert.match(
    refusal({
      secrets: [{ name: "K", value: SECRET, hosts: ["a.example"] }],
      harness: { env: [{ name: "K", value: "x" }] },
    }),
    /also set by harness\.env/,
  );
});

test("R4: exactly one source, a present value, and one a header can carry", () => {
  assert.match(
    refusal(held({ value: undefined })),
    /needs exactly one of value or valueFrom.*GATEWAY_KEY has neither.*\.env/s,
  );
  assert.match(refusal(held({ valueFrom: { secretKeyRef: { name: "s", key: "k" } } })), /not both/);
  assert.match(refusal(held({ value: "" })), /\.value is empty/);
  assert.match(refusal(held({ value: `${SECRET}\n` })), /outside printable ASCII.*not shown/s);
  assert.match(refusal(held({ value: ` ${SECRET}` })), /leading or trailing space/);
  assert.match(refusal(held({ value: "a\rb" })), /outside printable ASCII/);
});

test("R5: hosts must be given where no default exists, exact, and TLS", () => {
  // No hosts on a claimed name with no default: R5 refuses — `hosts` is the binding, and a pod
  // claims the name. A name no pod claims is not normalized at all, `hosts` or none.
  assert.match(refusal(held({ hosts: undefined })), /hosts is absent.*no single default host/);
  assert.deepEqual(heldSecretsOf(held({ hosts: undefined }), new Set()).manifest.secrets, []);
  assert.match(refusal(held({ hosts: [] })), /hosts is empty/);
  // A known name whose table host is regional has no default either.
  assert.match(refusal({ secrets: [{ name: "MOONSHOT_API_KEY", value: SECRET }] }), /no single default host/);
  for (const [entry, why] of [
    ["*.example.com", /wildcard/],
    ["http://gw.example.com", /not https/],
    ["https://user:pw@gw.example.com", /userinfo/],
    ["gw.example.com/v1", /path/],
    ["gw.example.com:0", /outside 1–65535/],
    ["gw.example.com:70000", /outside 1–65535/],
    ["gw_example.com", /not a DNS name/],
  ] as const) {
    assert.match(refusal(held({ hosts: [entry] })), why, entry);
  }
});

test("jr2 up accepts two secrets on one host in one header in one pod (ADR-0059, ADR-0079)", () => {
  // Two Slack workspaces in one pod: each server's token rides `Authorization: Bearer` to one host.
  const { manifest } = rules({
    secrets: [
      { name: "A_KEY", value: SECRET, hosts: ["gw.example.com"], headers: ["authorization", "x-api-key"] },
      { name: "B_KEY", value: `${SECRET}-2`, hosts: ["https://gw.example.com/other"], headers: ["x-api-key"] },
    ],
  });
  assert.deepEqual(
    manifest.secrets.map((s) => [s.name, s.hosts.map((h) => `${h.host}:${h.port}`), s.headers]),
    [
      ["A_KEY", ["gw.example.com:443"], ["authorization", "x-api-key"]],
      ["B_KEY", ["gw.example.com:443"], ["x-api-key"]],
    ],
  );
});

test("R6: a header that frames or routes the request cannot carry a secret; duplicates neither", () => {
  for (const header of [
    "host",
    "content-length",
    "transfer-encoding",
    "cookie",
    "proxy-authorization",
    "X-Api-Key",
    "a b",
  ]) {
    assert.match(refusal(held({ headers: [header] })), /headers\[0\] .* cannot carry a held secret/, header);
  }
  assert.match(refusal(held({ headers: ["x-api-key", "x-api-key"] })), /lists "x-api-key" twice/);
});

test("R7: the custom provider's key and a catalog gateway need https", () => {
  assert.match(
    refusal({
      secrets: [{ name: "VLLM_KEY", value: SECRET }],
      harness: {
        provider: { id: "v", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1", secret: "VLLM_KEY" },
      },
    }),
    /^harness\.provider\.baseUrl must be an https:\/\/ URL — the provider has a secret, VLLM_KEY/,
  );
  assert.match(
    refusal({ harness: { catalog: { anthropic: { baseUrl: "http://litellm.lan" } } } }),
    /catalog\.anthropic\.baseUrl must be an https:\/\/ URL/,
  );
  // In-cluster `.env` reads `""` — which `jr2 up`, host-side, refuses the same way.
  assert.match(refusal({ harness: { catalog: { anthropic: { baseUrl: "" } } } }), /must be an https:\/\/ URL/);
});

test("R8: a catalog key must be a provider with a known key, and not the custom provider's id", () => {
  assert.match(
    refusal({ harness: { catalog: { anthropik: { baseUrl: "https://x.example" } } } }),
    /"anthropik" is not a pi catalog provider/,
  );
  assert.match(
    refusal({
      harness: {
        provider: { id: "openai", api: "openai-completions", baseUrl: "https://x.example/v1" },
        catalog: { openai: { baseUrl: "https://y.example/v1" } },
      },
    }),
    /"openai" is also harness\.provider\.id/,
  );
});

test("R9: an explicit hosts that leaves out where a carried Agent's provider sends its calls", () => {
  const config: JR2Config = {
    secrets: [{ name: "ANTHROPIC_API_KEY", value: SECRET, hosts: ["litellm.corp.example"] }],
  };
  assert.match(
    refusal(config, { models: ["anthropic/claude-sonnet-4-6"] }),
    /hosts leaves out api\.anthropic\.com, where pi sends every "anthropic\/…" turn/,
  );
  // No Agent names an anthropic model: nothing would reach that host, so nothing to refuse.
  assert.equal(rules(config, { models: ["vllm/qwen"] }).manifest.secrets.length, 1);
});

test("R10: a referenced Secret or key that does not exist", () => {
  const ref = { name: "team", key: "anthropic" };
  const config: JR2Config = {
    secrets: [{ name: "ANTHROPIC_API_KEY", valueFrom: { secretKeyRef: ref } }],
  };
  assert.match(refusal(config, { secretKeys: () => undefined }), /names Secret "team", which does not exist/);
  assert.match(
    refusal(config, { secretKeys: () => ["openai"] }),
    /names key "anthropic" of Secret "team", which has no such key/,
  );
  const { manifest, values } = rules(config, { secretKeys: () => ["anthropic"] });
  assert.deepEqual(manifest.secrets[0]!.source, { kind: "secret", secret: "team", key: "anthropic" });
  assert.deepEqual(values, {}, "a referenced value is never read");
});

test("R13: a held Secret key that harness.env or harness.envFrom also hands the Harness", () => {
  const ref = { name: "team", key: "gateway" };
  const lookups: HeldLookups = { secretKeys: () => ["gateway"] };
  const config = (extra: JR2Config["harness"]): JR2Config => ({
    secrets: [{ name: "GATEWAY_KEY", valueFrom: { secretKeyRef: ref }, hosts: ["gw.example.com"] }],
    harness: { ...extra },
  });
  // The whole Secret, under its own key names: the Agent reads `gateway` from its env.
  assert.match(
    refusal(config({ envFrom: [{ secretRef: { name: "team" } }] }), lookups),
    /harness\.envFrom\[0\] loads Secret "team", which GATEWAY_KEY holds/,
  );
  // The same key under another name.
  assert.match(
    refusal(config({ env: [{ name: "GW", valueFrom: { secretKeyRef: ref } }] }), lookups),
    /harness\.env\[0\] reads key "gateway" of Secret "team", which GATEWAY_KEY holds/,
  );
  // Another key of the same Secret, and another Secret loaded whole, are the user's to hand over.
  assert.equal(
    rules(
      config({
        env: [{ name: "REGION", valueFrom: { secretKeyRef: { name: "team", key: "region" } } }],
        envFrom: [{ secretRef: { name: "other" } }],
      }),
      lookups,
    ).manifest.secrets.length,
    1,
  );
});

// ADR-0059, ADR-0068: the value of each entry of `secrets` is held — by a Custodian's `proxy` or
// an Effector — wherever it is placed, so harness.env never reads it, also when no Harness claims it.
test("R13: a Secret key that an entry of secrets reads, held or not by a Harness, never reaches harness.env", () => {
  // No Harness claims `slack`: an Effector holds it (ADR-0068).
  const refusal = (config: JR2Config): string => {
    assert.throws(() => heldSecretsOf(config, new Set()));
    try {
      heldSecretsOf(config, new Set());
    } catch (err) {
      return (err as Error).message;
    }
    return "";
  };
  const config = (extra: JR2Config["harness"]): JR2Config => ({
    secrets: [{ name: "slack", valueFrom: { secretKeyRef: { name: "user-slack", key: "webhook" } } }],
    harness: { ...extra },
  });
  assert.match(
    refusal(config({ env: [{ name: "HOOK", valueFrom: { secretKeyRef: { name: "user-slack", key: "webhook" } } }] })),
    /^harness\.env\[0\] reads key "webhook" of Secret "user-slack", which slack holds/,
  );
  assert.match(
    refusal(config({ envFrom: [{ secretRef: { name: "user-slack" } }] })),
    /^harness\.envFrom\[0\] loads Secret "user-slack", which slack holds/,
  );
  assert.match(
    refusal({ secrets: [{ name: "slack", value: SECRET }], harness: { env: [{ name: "COPY", value: SECRET }] } }),
    /^harness\.env\[0\] \(COPY\) is set to the value slack holds/,
  );
});

test("R13: a harness.env literal equal to a held literal", () => {
  assert.match(
    refusal(held({}, { env: [{ name: "COPY", value: SECRET }] })),
    /harness\.env\[0\] \(COPY\) is set to the value GATEWAY_KEY holds/,
  );
});

test("R13: the kit's Secrets never reach the Harness, by env or envFrom, whatever is held", () => {
  for (const secret of [
    "jr2-instance",
    "jr2-held-secrets-instance",
    "jr2-held-secrets-ws-0123456789abcdef",
    "jr2-held-tls",
    "jr2-held-ca",
    "jr2-instance-effector",
    // The literal Effect secrets of each Workspace's Effector, each git.credentials entry's clone and
    // push Secrets, and a reserved suffix of a Sandbox's name: as R13 guards the Instance Effector's.
    "jr2-effector-ws-0123456789abcdef",
    "jr2-git-0a1b2c3d",
    "jr2-git-push-0a1b2c3d",
    "ws-run-1-effector",
    // Each pod's own credentials (ADR-0076): the real control token beside the Stand-ins.
    "jr2-instance-harness-token",
    "jr2-instance-harness-standins",
    "ws-run-1-token",
    // Each Sandbox's credentials on the Fence (ADR-0084): its slot Secret (the real tokens, the
    // control Stand-in, the leaf keys) and its Stand-ins, and the Instance's dial token.
    "jr2-custodian-slot-3",
    "ws-run-1-standins",
    "jr2-custodian-dial",
    // Each name with the kit's prefix (ADR-0078): a Caller's token, the digests of the Callers and the
    // Hooks, the capability key, a provider check pod's Secrets (they hold a literal model key), and
    // each one that the kit adds later.
    "jr2-caller-ci",
    "jr2-caller-digests",
    "jr2-hook-digests",
    "jr2-capability-key",
    "jr2-provider-preflight-ab12cd34-0-held",
    "jr2-provider-preflight-ab12cd34-0-harness-env",
    "jr2-harness-env",
    "jr2-sandbox-env",
    "jr2-anything",
  ]) {
    for (const tier of ["harness", "sandbox"] as const) {
      assert.match(
        refusal({ [tier]: { env: [{ name: "X", valueFrom: { secretKeyRef: { name: secret, key: "k" } } }] } }),
        new RegExp(`${tier}\\.env\\[0\\] \\(X\\) reads Secret "${secret}", which is the kit's`),
      );
      assert.match(
        refusal({ [tier]: { envFrom: [{ secretRef: { name: secret } }] } }),
        new RegExp(`${tier}\\.envFrom\\[0\\] loads Secret "${secret}", which is the kit's`),
      );
    }
  }
  // Each ConfigMap with the kit's prefix: a `proxy`'s config holds the pair's signed capability.
  for (const cm of ["jr2-proxy-abcdefghijkl", "jr2-ca", "jr2-images", "jr2-anything"]) {
    for (const tier of ["harness", "sandbox"] as const) {
      assert.match(
        refusal({ [tier]: { env: [{ name: "X", valueFrom: { configMapKeyRef: { name: cm, key: "k" } } }] } }),
        new RegExp(`${tier}\\.env\\[0\\] \\(X\\) reads ConfigMap "${cm}", which is the kit's`),
      );
      assert.match(
        refusal(
          { [tier]: { envFrom: [{ configMapRef: { name: cm } }] } },
          { envFromKeys: new Map([[`configmap/${cm}`, []]]) },
        ),
        new RegExp(`${tier}\\.envFrom\\[0\\] loads ConfigMap "${cm}", which is the kit's`),
      );
    }
  }
  // The user's own: a name that holds the prefix after its start.
  rules({ harness: { env: [{ name: "X", valueFrom: { configMapKeyRef: { name: "team-jr2-", key: "k" } } }] } });
  rules({ sandbox: { env: [{ name: "X", valueFrom: { secretKeyRef: { name: "my-jr2-env", key: "k" } } }] } });
});

// ADR-0051, ADR-0059: a Secret that a git.credentials entry names holds a deploy key or a signing key,
// which the Repo cache and the Effector use; neither tier reads it, by env or envFrom.
test("R13: a Secret that a git.credentials entry names reaches neither tier", () => {
  const git = {
    credentials: [
      { match: "github.com/acme/", sshKey: { secretRef: { name: "acme-clone" } } },
      {
        match: "gitlab.example.com/",
        push: { sshKey: { secretRef: { name: "gl-push" } } },
        sign: { gpgKey: { secretRef: { name: "gl-gpg" } }, name: "n", email: "e" },
      },
      { match: "*", sign: { sshKey: { secretRef: { name: "any-sign" } }, name: "n", email: "e" } },
    ],
  };
  for (const [secret, match] of [
    ["acme-clone", "github.com/acme/"],
    ["gl-push", "gitlab.example.com/"],
    ["gl-gpg", "gitlab.example.com/"],
    ["any-sign", "*"],
  ] as const) {
    for (const tier of ["harness", "sandbox"] as const) {
      const fromEnv = refusal({
        git,
        [tier]: { env: [{ name: "X", valueFrom: { secretKeyRef: { name: secret, key: "identity" } } }] },
      });
      assert.match(
        fromEnv,
        new RegExp(
          `${tier}\\.env\\[0\\] reads key "identity" of Secret "${secret}", which the git\\.credentials entry "${match.replace("*", "\\*")}" holds`,
        ),
      );
      const fromEnvFrom = refusal(
        { git, [tier]: { envFrom: [{ secretRef: { name: secret } }] } },
        { envFromKeys: new Map([[`secret/${secret}`, []]]) },
      );
      assert.match(
        fromEnvFrom,
        new RegExp(`${tier}\\.envFrom\\[0\\] loads Secret "${secret}", which the git\\.credentials entry`),
      );
      // A git credential cannot be granted to a workspace(): the advice is to drop the entry.
      for (const message of [fromEnv, fromEnvFrom]) {
        assert.match(message, /Drop the entry; the Repo cache and the Effector alone use a git credential/);
        assert.doesNotMatch(message, /workspace\(\)|Move the held key/);
      }
    }
  }
});

test("R11: harness.env may not set a proxy or a trust variable, whether or not a secret is held (ADR-0084)", () => {
  assert.match(
    refusal(held({}, { env: [{ name: "HTTPS_PROXY", value: "http://corp-proxy:3128" }] })),
    /harness\.env\[0\] sets HTTPS_PROXY, a proxy variable, and the Harness has no proxy/,
  );
  // Nothing held: each call of the Harness goes to the Custodian's `proxy` all the same, so no
  // proxy variable, and jr2 sets the trust.
  for (const name of ["HTTPS_PROXY", "all_proxy", "NODE_USE_ENV_PROXY"]) {
    assert.throws(
      () => rules({ harness: { env: [{ name, value: "http://p" }] } }),
      new RegExp(`harness\\.env\\[0\\] sets ${name}, a proxy variable, and the Harness has no proxy`),
    );
  }
  assert.throws(
    () => rules({ harness: { env: [{ name: "SSL_CERT_FILE", value: "/etc/ssl/mine.crt" }] } }),
    /harness\.env\[0\] sets SSL_CERT_FILE, a trust variable, which is jr2's own.*harness\.caBundle/,
  );
});

test("R12: a path prefix nothing can step around", () => {
  for (const path of [
    "v1/messages",
    "/v1/../admin",
    "/v1/%2e%2e/admin",
    "/v1%2Fadmin",
    '/v1"x',
    "/v1\\x",
    "/v1%5cx",
    "/v1;x",
  ]) {
    assert.match(refusal(held({ paths: [path] })), /paths\[0\]/, path);
  }
});

test("a stated scheme is an RFC 7235 token of at most 64 characters, not Basic, and it rides the binding (ADR-0059)", () => {
  assert.equal(rules(held({ scheme: "Splunk" })).manifest.secrets[0]?.scheme, "Splunk");
  assert.equal(rules(held({ scheme: "x!#$%&'*+.^_`|~-9" })).manifest.secrets[0]?.scheme, "x!#$%&'*+.^_`|~-9");
  assert.equal(rules(held({ scheme: "a".repeat(64) })).manifest.secrets[0]?.scheme, "a".repeat(64));
  assert.equal("scheme" in rules(held({})).manifest.secrets[0]!, false, "absent: the token schemes");
  for (const scheme of ["", "Two words", "Bad:colon", "Tök", "a".repeat(65), "Bearer\t"]) {
    assert.equal(
      refusal(held({ scheme })),
      `secrets[0].scheme ${JSON.stringify(scheme)} is not an auth scheme — a token of at most 64 letters, digits and ` +
        "!#$%&'*+.^_`|~- (RFC 7235), which the Custodian swaps in place of the token schemes and the bare Stand-in " +
        "(ADR-0059)",
      JSON.stringify(scheme),
    );
  }
  for (const scheme of ["Basic", "bAsIc"]) {
    assert.equal(
      refusal(held({ scheme })),
      `secrets[0].scheme ${JSON.stringify(scheme)} is Basic, whose credential is a pair the Custodian does not ` +
        "make from a Held secret — drop scheme, or name the scheme that the host takes (ADR-0059)",
    );
  }
});

// An MCP server's secret (ADR-0079): bound to the host of the url of each server that names it, in
// `authorization` alone, when the entry names no `hosts`; R7 wants an https url for a server with a
// secret; R9 refuses explicit `hosts` that leave out a naming server's host.
test("an MCP server's secret with no hosts is bound to its url's host, in authorization; explicit hosts keep theirs", () => {
  const mcp: JR2Config["mcp"] = {
    a: { url: "https://mcp.a.example/mcp", secret: "A_TOKEN" },
    b: { url: "https://mcp.b.example:8443/mcp", secret: "A_TOKEN" },
  };
  const { manifest } = rules({ secrets: [{ name: "A_TOKEN", value: SECRET }], mcp });
  assert.deepEqual(manifest.secrets[0]?.hosts, [
    { host: "mcp.a.example", port: 443, leaf: leafStem("mcp.a.example", 443) },
    { host: "mcp.b.example", port: 8443, leaf: leafStem("mcp.b.example", 8443) },
  ]);
  assert.deepEqual(manifest.secrets[0]?.headers, ["authorization"]);
  // `headers` written keep theirs when they hold `authorization`; `hosts` written that hold the url's
  // host keep theirs too; `paths` written that cover the url's path keep theirs.
  const own = rules({
    secrets: [
      {
        name: "A_TOKEN",
        value: SECRET,
        hosts: ["mcp.a.example", "mcp.b.example:8443"],
        headers: ["authorization", "x-token"],
        paths: ["/mcp"],
      },
    ],
    mcp,
  });
  assert.deepEqual(own.manifest.secrets[0]?.headers, ["authorization", "x-token"]);
  assert.deepEqual(own.manifest.secrets[0]?.paths, ["/mcp"]);
  // `headers` that leave out `authorization`, where the Harness sends the Stand-in, are refused.
  assert.throws(
    () =>
      rules({
        secrets: [
          { name: "A_TOKEN", value: SECRET, hosts: ["mcp.a.example", "mcp.b.example:8443"], headers: ["x-token"] },
        ],
        mcp,
      }),
    {
      message:
        'secrets[0].headers leaves out "authorization", where the Harness sends the Stand-in of A_TOKEN to ' +
        "mcp.a.url — each call there would arrive with no credential. Add it, or drop headers to take " +
        "that default (ADR-0059, ADR-0079)",
    },
  );
  // `paths` that do not cover the url's path, by the Custodian's prefix rule, are refused.
  for (const paths of [["/other"], ["/mc"], ["/mcp/v2"]]) {
    assert.throws(
      () => rules({ secrets: [{ name: "A_TOKEN", value: SECRET, paths }], mcp }),
      {
        message:
          "secrets[0].paths does not cover /mcp, the path of each call to mcp.a.url, whose secret A_TOKEN is — each " +
          'one would be refused with 403. Add "/mcp", or drop paths (ADR-0059, ADR-0079)',
      },
      paths.join(),
    );
  }
  for (const paths of [["/"], ["/mcp"], ["/other", "/m/", "/mcp"]]) {
    assert.doesNotThrow(() => rules({ secrets: [{ name: "A_TOKEN", value: SECRET, paths }], mcp }), paths.join());
  }
  // A stated scheme that is not Bearer is refused: the Harness sends `Bearer <Stand-in>`, which the
  // Custodian then does not swap, and so it removes the header on each call.
  for (const scheme of ["Splunk", "Token"]) {
    assert.throws(
      () => rules({ secrets: [{ name: "A_TOKEN", value: SECRET, scheme }], mcp }),
      {
        message:
          `secrets[0].scheme "${scheme}" is not Bearer, the scheme in which the Harness sends the Stand-in of ` +
          "A_TOKEN to mcp.a.url — the Custodian would not swap it, and each call there would arrive with " +
          "no credential. Drop scheme, or state Bearer (ADR-0059, ADR-0079)",
      },
      scheme,
    );
  }
  for (const scheme of ["Bearer", "bearer"]) {
    assert.equal(
      rules({ secrets: [{ name: "A_TOKEN", value: SECRET, scheme }], mcp }).manifest.secrets[0]?.scheme,
      scheme,
    );
  }
  // A server that is not named does not bind: nothing claims its secret.
  assert.deepEqual(
    heldSecretsOf({ secrets: [{ name: "A_TOKEN", value: SECRET }], mcp }, new Set()).manifest.secrets,
    [],
  );
});

test("R7 and R9 for an MCP server: an https url with a secret, and hosts that hold the url's host", () => {
  assert.match(
    refusal({
      secrets: [{ name: "A_TOKEN", value: SECRET }],
      mcp: { "a-b": { url: "http://mcp.a.example/mcp", secret: "A_TOKEN" } },
    }),
    /^mcp\.a-b\.url must be an https:\/\/ URL — the server has a secret, A_TOKEN, .*process\.env\.A_B_URL/,
  );
  assert.match(
    refusal({
      secrets: [{ name: "A_TOKEN", value: SECRET, hosts: ["gw.example.com"] }],
      mcp: { a: { url: "https://mcp.a.example/mcp", secret: "A_TOKEN" } },
    }),
    /secrets\[0\]\.hosts leaves out mcp\.a\.example, the host of mcp\.a\.url, whose secret A_TOKEN is/,
  );
});

// ADR-0059, ADR-0076: `sandbox.env` and `sandbox.envFrom` reach the `sandbox` container alone, so
// they take the names that a Workspace's env takes (the operator's reservedEnv: JR2_, trust, proxy,
// loader, container) and no model key: the Agent reads each value of the Sandbox.
test("sandbox.env and each key that sandbox.envFrom loads take the names of a Workspace's env, and no model key (ADR-0059, ADR-0076)", async () => {
  const table = await reservedEnvTable();
  assert.deepEqual([...CONTAINER_ENV].sort(), table.of("container"));
  for (const name of [...table.of("trust", "proxy", "loader", "container"), "JR2_MENU_ONLY", "https_proxy"]) {
    assert.match(
      refusal({ sandbox: { env: [{ name, value: "/x" }] } }),
      new RegExp(`^sandbox\\.env\\[0\\] sets ${name},`),
      name,
    );
    assert.match(
      refusal(
        { sandbox: { envFrom: [{ configMapRef: { name: "c" } }] } },
        { envFromKeys: new Map([["configmap/c", ["LOG_LEVEL", name]]]) },
      ),
      new RegExp(`^sandbox\\.envFrom\\[0\\] loads ConfigMap "c", which carries ${name},`),
      name,
    );
  }
  // The names that the Harness sets in its own env are not the Sandbox's: a build may set TMPDIR.
  for (const name of [...table.of("domain").filter((n) => !n.startsWith("JR2_")), "E2E_SANDBOX_MARK"]) {
    rules({ sandbox: { env: [{ name, value: "/x" }] } });
  }
  assert.match(
    refusal({ sandbox: { envFrom: [{ prefix: "JR2_", secretRef: { name: "empty" } }] } }, { envFromKeys: new Map() }),
    /^sandbox\.envFrom\[0\]\.prefix JR2_ makes names of jr2's own/,
  );
  assert.match(
    refusal({ sandbox: { env: [{ name: "ANTHROPIC_API_KEY", value: SECRET }] } }),
    /^sandbox\.env\[0\] sets ANTHROPIC_API_KEY, a model key, and the Agent reads each value of the Sandbox — hold it instead: secrets: \[/,
  );
  assert.match(
    refusal(
      { sandbox: { envFrom: [{ secretRef: { name: "team" } }] } },
      { envFromKeys: new Map([["secret/team", ["OPENAI_API_KEY"]]]) },
    ),
    /^sandbox\.envFrom\[0\] loads Secret "team", which carries OPENAI_API_KEY — a model key/,
  );
});

// ADR-0059: a Held secret's Stand-in is an env value of its name in the `sandbox` container of a
// Sandbox that it is granted to, so `sandbox.env` and `sandbox.envFrom` take no such name.
test("a Held secret's name is no name of sandbox.env and no key of sandbox.envFrom (ADR-0059)", () => {
  assert.match(
    refusal({ ...held({}), sandbox: { env: [{ name: "GATEWAY_KEY", value: "x" }] } }),
    /^secrets\[0\]\.name GATEWAY_KEY is also set by sandbox\.env\[0\]/,
  );
  assert.match(
    refusal(
      { ...held({}), sandbox: { envFrom: [{ prefix: "GATEWAY_", configMapRef: { name: "c" } }] } },
      { envFromKeys: new Map([["configmap/c", ["KEY"]]]) },
    ),
    /^secrets\[0\]\.name GATEWAY_KEY is also a key that sandbox\.envFrom\[0\] loads from ConfigMap "c"/,
  );
});

// ADR-0059, ADR-0076: a held value, and a Secret of the kit's, reach the Sandbox under no name. The
// literals of each tier are the kit's: neither tier reads the other's.
test("R13 for the Sandbox: no held value and no Secret of the kit's reaches sandbox.env or sandbox.envFrom (ADR-0059)", () => {
  const ref = { name: "team", key: "gateway" };
  const lookups: HeldLookups = { secretKeys: () => ["gateway"] };
  const config = (sandbox: JR2Config["sandbox"]): JR2Config => ({
    secrets: [{ name: "GATEWAY_KEY", valueFrom: { secretKeyRef: ref }, hosts: ["gw.example.com"] }],
    sandbox,
  });
  assert.match(
    refusal(config({ env: [{ name: "GW", valueFrom: { secretKeyRef: ref } }] }), lookups),
    /^sandbox\.env\[0\] reads key "gateway" of Secret "team", which GATEWAY_KEY holds/,
  );
  assert.match(
    refusal(config({ envFrom: [{ secretRef: { name: "team" } }] }), lookups),
    /^sandbox\.envFrom\[0\] loads Secret "team", which GATEWAY_KEY holds/,
  );
  assert.match(
    refusal({ ...held({}), sandbox: { env: [{ name: "COPY", value: SECRET }] } }),
    /^sandbox\.env\[0\] \(COPY\) is set to the value GATEWAY_KEY holds/,
  );
  for (const secret of ["jr2-instance", "jr2-held-tls", "jr2-custodian-slot-3", "jr2-harness-env", "jr2-sandbox-env"]) {
    assert.match(
      refusal({ sandbox: { env: [{ name: "X", valueFrom: { secretKeyRef: { name: secret, key: "k" } } }] } }),
      new RegExp(`^sandbox\\.env\\[0\\] \\(X\\) reads Secret "${secret}", which is the kit's`),
    );
    assert.match(
      refusal({ sandbox: { envFrom: [{ secretRef: { name: secret } }] } }),
      new RegExp(`^sandbox\\.envFrom\\[0\\] loads Secret "${secret}", which is the kit's`),
    );
  }
  // harness.env reads no literal of the Sandbox's tier either.
  assert.match(
    refusal({ harness: { env: [{ name: "X", valueFrom: { secretKeyRef: { name: "jr2-sandbox-env", key: "k" } } }] } }),
    /^harness\.env\[0\] \(X\) reads Secret "jr2-sandbox-env", which is the kit's/,
  );
  // Another key of the same Secret, and a Secret of the user's that holds nothing held, are the user's.
  rules(
    config({
      env: [{ name: "REGION", valueFrom: { secretKeyRef: { name: "team", key: "region" } } }],
      envFrom: [{ secretRef: { name: "other" } }],
    }),
    lookups,
  );
});

// ADR-0059, ADR-0076: each entry of a tier's env has exactly one of a `value` and a `valueFrom`, a
// name that a shell can read, and a name of its own. `jr2 up` refuses each fault before the operator
// does at converge, so no pod waits on a key that its tier's Secret does not hold.
test("each entry of harness.env and sandbox.env has one value, a variable name and a name of its own (ADR-0059, ADR-0076)", () => {
  for (const tier of ["harness", "sandbox"] as const) {
    const at = (env: unknown[], envFrom?: unknown[]): JR2Config =>
      ({ [tier]: { env, ...(envFrom ? { envFrom } : {}) } }) as JR2Config;
    assert.match(
      refusal(at([{ name: "FOO", value: undefined }])),
      new RegExp(`^${tier}\\.env\\[0\\]\\.value is empty — set FOO in \\.env`),
    );
    assert.match(
      refusal(at([{ name: "FOO" }])),
      new RegExp(`^${tier}\\.env\\[0\\]\\.value is empty — set FOO in \\.env`),
    );
    assert.match(
      refusal(at([{ name: "FOO", value: "x", valueFrom: { secretKeyRef: { name: "s", key: "k" } } }])),
      new RegExp(`^${tier}\\.env\\[0\\] \\(FOO\\) has a value and a valueFrom`),
    );
    for (const name of ["1BAD", "A-B", "", `A${"B".repeat(128)}`]) {
      assert.match(
        refusal(at([{ name, value: "x" }])),
        new RegExp(`^${tier}\\.env\\[0\\]\\.name .* is not a variable name`),
      );
    }
    assert.match(
      refusal(
        at([
          { name: "FOO", value: "x" },
          { name: "FOO", value: "y" },
        ]),
      ),
      new RegExp(`^${tier}\\.env\\[1\\]\\.name FOO is set two times`),
    );
    assert.match(
      refusal(at([], [{ prefix: "1X", configMapRef: { name: "c" } }]), { envFromKeys: new Map() }),
      new RegExp(`^${tier}\\.envFrom\\[0\\]\\.prefix 1X is no start of a variable name`),
    );
    assert.match(
      refusal(at([], [{}]), { envFromKeys: new Map() }),
      new RegExp(`^${tier}\\.envFrom\\[0\\] names no Secret and no ConfigMap, or both`),
    );
    assert.match(
      refusal(at([], [{ secretRef: { name: "s" }, configMapRef: { name: "c" } }]), { envFromKeys: new Map() }),
      new RegExp(`^${tier}\\.envFrom\\[0\\] names no Secret and no ConfigMap, or both`),
    );
    rules(
      at([
        { name: "lower_ok", value: "" },
        { name: "_X", valueFrom: { configMapKeyRef: { name: "c", key: "k" } } },
      ]),
    );
  }
});

// ADR-0059, ADR-0068: the Instance Harness's mTLS key is the kit's: it reaches neither tier.
test("the Instance Custodian's Harness Secret reaches neither tier (ADR-0059, ADR-0068)", () => {
  for (const tier of ["harness", "sandbox"] as const) {
    const secret = "jr2-instance-custodian-harness";
    assert.match(
      refusal({ [tier]: { env: [{ name: "X", valueFrom: { secretKeyRef: { name: secret, key: "harness.key" } } }] } }),
      new RegExp(`^${tier}\\.env\\[0\\] \\(X\\) reads Secret "${secret}", which is the kit's`),
    );
    assert.match(
      refusal({ [tier]: { envFrom: [{ secretRef: { name: secret } }] } }),
      new RegExp(`^${tier}\\.envFrom\\[0\\] loads Secret "${secret}", which is the kit's`),
    );
  }
});

// packages/operator/testdata/kit-secrets.json is the one table of the kit's Secrets: the operator refuses
// each of them in each tier at converge, so a Secret that one lets through cannot come unseen.
test("the kit's Secrets are the table's, which the operator refuses too (ADR-0059, ADR-0076)", async () => {
  const table = JSON.parse(
    await readFile(new URL("../../../operator/testdata/kit-secrets.json", import.meta.url), "utf8"),
  ) as { prefix: string; ownLiterals: Record<string, string>; sandboxSuffixes: string[] };
  assert.equal(KIT_PREFIX, table.prefix);
  assert.deepEqual(table.ownLiterals, { harness: HARNESS_ENV_SECRET, sandbox: SANDBOX_ENV_SECRET });
  assert.deepEqual([...KIT_SANDBOX_SECRET_SUFFIXES].sort(), [...table.sandboxSuffixes].sort());
});

// packages/orchestrator/testdata/model-keys.json holds the names of the known model keys: the operator refuses
// each of them in each tier at converge, as `jr2 up` does first (ADR-0059).
test("the known model keys are the table that the operator reads too (ADR-0059)", async () => {
  const table = JSON.parse(await readFile(new URL("../../testdata/model-keys.json", import.meta.url), "utf8")) as {
    names: string[];
  };
  assert.deepEqual(Object.keys(MODEL_KEYS).sort(), [...table.names].sort());
});

// A `valueFrom` of either tier reads a Secret's key, a ConfigMap's key, a field of the pod or a
// resource of the container. A `fileKeyRef` reads a volume of the pod, and each volume is jr2's.
test("R13: an entry of either tier takes exactly one valueFrom of four kinds, and the operator takes the same four", async () => {
  for (const tier of ["harness", "sandbox"] as const) {
    for (const valueFrom of [
      { fileKeyRef: { volumeName: "proxy-keys", path: "keys.env", key: "A" } },
      { fieldRef: { fieldPath: "status.podIP" }, secretKeyRef: { name: "team", key: "A" } },
      {},
    ]) {
      assert.match(
        refusal({ [tier]: { env: [{ name: "A", valueFrom }] } }),
        new RegExp(
          `^${tier}\\.env\\[0\\] \\(A\\) has valueFrom \\{ .*\\}: write exactly one of secretKeyRef, configMapKeyRef, fieldRef, resourceFieldRef`,
        ),
      );
    }
    rules({ [tier]: { env: [{ name: "POD_IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } }] } });
    rules({ [tier]: { env: [{ name: "CPUS", valueFrom: { resourceFieldRef: { resource: "limits.cpu" } } }] } });
  }
  const go = await readFile(new URL("../../../operator/internal/workspace/converged.go", import.meta.url), "utf8");
  const list = /valueFromKinds = \[\]string\{([^}]*)\}/.exec(go)?.[1] ?? "";
  assert.deepEqual(
    list.split(",").map((s) => s.trim().replace(/"/g, "")),
    [...VALUE_FROM_KINDS],
  );
});
