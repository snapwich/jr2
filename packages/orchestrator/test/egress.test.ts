// The Egress list (ADR-0084): the names that a Sandbox may reach. The author's two forms, the
// defaults (no port: 443 and 80), the wildcards (TLS and HTTP only, each with a warning), the
// refusal of an address, and a `workspace()` list that replaces the Instance's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type JR2Config } from "../src/config.ts";
import { egressWarnings, parseEgressList, sshHostOf } from "../src/egress.ts";
import { bearer, file, http, secret, text } from "../src/http-effect.ts";
import { placementWalkOf } from "../src/assembly-checks.ts";
import { workspaceHeldPod } from "../src/held-secrets.ts";
import { refuseEffectSecrets, secretPlacementsOf, type PlacementWalk } from "../src/secret-placement.ts";
import { workspacePodsOf, type CarriedEffect, type WorkspacePod } from "../src/parts.ts";
import { jr2Setup } from "../src/setup.ts";
import { workspace } from "../src/workspace.ts";
import { customize } from "../src/customize.ts";

const FORMS = 'an entry is "host", "host:port", "*.domain", "*", or { host, port?, intercept: true } (ADR-0084)';

const ws = (pod: Partial<WorkspacePod> = {}, workflow = "ticket") => ({
  workflow,
  pod: { path: [], route: [], secrets: [], models: [], effects: [], bindings: {}, ...pod } as WorkspacePod,
});
const walk = (w: Partial<PlacementWalk>): PlacementWalk => ({ effects: [], workspaces: [], ...w });
const ROOT = workspaceHeldPod({ workflow: "ticket", route: [] });

/** The parsed list of each Workspace, by its pod key: `[host, ports]` of each item. */
function listsOf(config: JR2Config, w: PlacementWalk): Record<string, Array<[string, number[]]>> {
  return Object.fromEntries(
    secretPlacementsOf(config, w).held.map((p) => [p.pod, p.egress.list.map((i) => [i.host, i.ports])]),
  );
}

test("both entry forms parse; an entry with no port permits 443 and 80", () => {
  assert.deepEqual(
    parseEgressList("egress", ["GitHub.com.", "registry.npmjs.org:8443", { host: "pypi.org", intercept: true }]),
    [
      { at: "egress[0]", host: "github.com", match: "name", ports: [443, 80], intercept: false },
      { at: "egress[1]", host: "registry.npmjs.org", match: "name", ports: [8443], intercept: false },
      { at: "egress[2]", host: "pypi.org", match: "name", ports: [443, 80], intercept: true },
    ],
  );
});

test("a `*.` entry and `*` parse as wildcards, and a wildcard is never intercepted", () => {
  const list = parseEgressList("egress", ["*.example.com", "*"]);
  assert.deepEqual(
    list.map((i) => [i.match, i.host]),
    [
      ["below", "example.com"],
      ["any", "*"],
    ],
  );
  assert.throws(
    () => parseEgressList("egress", [{ host: "*.example.com", intercept: true }]),
    /intercepts a wildcard; the Custodian intercepts an exact name,/,
  );
});

test('"*." is a `*.` entry with no domain and is refused, not read as "*"; a `*.` domain gets the checks of a name', () => {
  // An entry `*.${process.env.X ?? ""}` with X unset is "*.": read as "*", it would permit each name.
  for (const entry of ["*.", "*.:8080", { host: "*." }, { host: "*.", port: 8080 }]) {
    assert.throws(
      () => parseEgressList("egress", [entry]),
      (err: Error) => {
        assert.match(err.message, /^egress\[0\] .* is not \* and then a DNS name — /);
        return true;
      },
      JSON.stringify(entry),
    );
  }
  assert.deepEqual(
    parseEgressList("egress", ["*", "*.Example.COM."]).map((i) => [i.match, i.host]),
    [
      ["any", "*"],
      ["below", "example.com"],
    ],
  );
  assert.throws(() => parseEgressList("egress", ["*.localhost"]), /is a loopback name/);
  assert.throws(() => parseEgressList("egress", ["*.1"]), /is read as an address, because its last label is a number/);
  assert.throws(() => parseEgressList("egress", ["*.127.0.0.1"]), /its last label is a number/);
  // A label of more than 63 characters: no name has one (RFC 1035).
  const long = `${"a".repeat(64)}.example.com`;
  assert.throws(() => parseEgressList("egress", [{ host: long, intercept: true }]), /is not a DNS name/);
  assert.throws(() => parseEgressList("egress", [`*.${long}`]), /is not \* and then a DNS name/);
  assert.equal(parseEgressList("egress", [`${"a".repeat(63)}.example.com`]).length, 1);
});

test("jr2 up warns for `*` and for each `*.` entry, by its config path", () => {
  const items = parseEgressList("egress", ["github.com", "*.npmjs.org", "*"]);
  assert.deepEqual(egressWarnings(items), [
    'egress[1] "*.npmjs.org" permits each name below npmjs.org, for TLS and HTTP: the Custodian resolves each such ' +
      "name, so the owner of npmjs.org sees each label that Workspace code puts in one. Name the hosts instead (ADR-0084)",
    'egress[2] "*" permits each name, for TLS and HTTP: Workspace code can send what it reads to any such host. ' +
      "Name the hosts instead (ADR-0084)",
  ]);
  // Through the placement: the Instance's list once, and each workspace()'s own list by its path.
  const out = secretPlacementsOf(
    { egress: ["*"] },
    walk({ workspaces: [ws({ egress: ["*.example.com"] }), ws({}, "other")] }),
  );
  assert.deepEqual(
    out.warnings.map((w) => w.split(" permits")[0]),
    ['jr2.config.ts at egress[0] "*"', 'workflow "ticket": workspace() egress[0] "*.example.com"'],
  );
});

test("an address is never an entry: IPv4, IPv6 and a range are refused, with the same words", () => {
  const refused = (entry: unknown, why: RegExp) =>
    assert.throws(
      () => parseEgressList("egress", [entry]),
      (err: Error) => {
        assert.match(err.message, why);
        assert.ok(err.message.startsWith("egress[0] "), err.message);
        assert.ok(err.message.endsWith(FORMS), err.message);
        return true;
      },
    );
  const address = /is an address, and an address is never an entry: a Sandbox reaches a host by its name alone/;
  refused("10.0.0.5", address);
  refused("10.0.0.5:8000", address);
  refused({ host: "10.0.0.5", port: 8000, intercept: true }, address);
  refused("[2001:db8::1]:443", address);
  refused("2001:db8::1", address);
  refused({ host: "2001:db8::1", port: 443 }, address);
  refused("10.0.0.0/8", /is a range, and an address is never an entry/);
  refused("https://github.com", /is a URL/);
  refused("github.com/acme", /has a path/);
  refused("localhost:8000", /is a loopback name/);
  // A name whose last label is a number is an address to a URL parser and to inet_aton.
  refused("0x7f000001:80", /is read as an address, because its last label is a number/);
  refused("0x7f.1:80", /its last label is a number/);
  refused("127.1:80", /its last label is a number/);
  refused({ host: "0177.0.0.1", port: 80 }, /its last label is a number/);
  assert.equal(parseEgressList("egress", ["0x7f.example.com", "a1.example"]).length, 2, "a hex label inside a name");
  refused("custodian.jr2.internal", /names jr2\.internal, the domain of jr2's own names/);
  refused("*.jr2.internal", /names jr2\.internal/);
  refused("git*hub.com", /holds a \* that is not/);
  refused("github.com:0", /has a port outside 1–65535/);
  refused({ host: "github.com", port: 70000 }, /has a port outside 1–65535/);
  refused({ host: "github.com:22" }, /put the port in port/);
  refused({ host: "github.com", tls: true }, /has the field tls/);
});

test("the config load checks only that egress is a list; jr2 up refuses a bad entry by its path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-egress-"));
  const file = join(dir, "jr2.config.ts");
  await writeFile(file, `export default { egress: "github.com" };\n`);
  await assert.rejects(loadConfig(dir), (err: Error) => err.message.startsWith(`${file} at egress must be a list`));
  // In-cluster `.env` is absent, so an entry that reads it is empty there: the load keeps it, and
  // the door's walk does not parse it. Host-side, with the value unset, jr2 up refuses it.
  const env = "JR2_EGRESS_TEST_ADDR";
  delete process.env[env];
  // One directory per load: the module cache keeps the first import of a file.
  const fromEnv = async () => {
    const d = await mkdtemp(join(tmpdir(), "jr2-egress-"));
    await writeFile(
      join(d, "jr2.config.ts"),
      `export default { egress: [process.env.${env} ?? "", process.env.${env}] };\n`,
    );
    return (await loadConfig(d))!;
  };
  const unset = await fromEnv();
  assert.deepEqual(unset.egress, ["", undefined]);
  const w = walk({ workspaces: [ws()] });
  assert.doesNotThrow(() => refuseEffectSecrets(unset, w, { egress: false }), "the door");
  // `jr2 up` and `jr2 check` refuse it in the converged facts' refusals (`egressFactsOf`).
  assert.doesNotThrow(() => refuseEffectSecrets(unset, w), "it reads no Egress list");
  assert.throws(
    () => secretPlacementsOf(unset, w),
    (err: Error) => err.message.startsWith('jr2.config.ts at egress[0] "" is empty'),
  );
  process.env[env] = "llm.example.com:8000";
  try {
    const set = await fromEnv();
    assert.deepEqual(set.egress, ["llm.example.com:8000", "llm.example.com:8000"]);
    assert.doesNotThrow(() => refuseEffectSecrets(set, w));
    assert.deepEqual(listsOf(set, w)[ROOT], [
      ["llm.example.com", [8000]],
      ["llm.example.com", [8000]],
    ]);
  } finally {
    delete process.env[env];
  }
});

test("a workspace() list replaces the Instance's whole; with none, the Instance's applies", () => {
  const config: JR2Config = { egress: ["github.com", "registry.npmjs.org:443"] };
  const lists = listsOf(config, walk({ workspaces: [ws({ egress: ["pypi.org:443"] }), ws({}, "other")] }));
  assert.deepEqual(lists[ROOT], [["pypi.org", [443]]], "its own list, and nothing of the Instance's");
  assert.deepEqual(lists[workspaceHeldPod({ workflow: "other", route: [] })], [
    ["github.com", [443, 80]],
    ["registry.npmjs.org", [443]],
  ]);
  // An empty list is a list: it permits no entry.
  assert.deepEqual(listsOf(config, walk({ workspaces: [ws({ egress: [] })] }))[ROOT], []);
  assert.throws(
    () => secretPlacementsOf({}, walk({ workspaces: [ws({ egress: ["10.250.0.9:80"] })] })),
    /^Error: workflow "ticket": workspace\(\) egress\[0\] "10\.250\.0\.9:80" is an address/,
  );
});

test("workspace() carries its list to the walk, refuses a bad entry when called, and customize() keeps it", () => {
  const body = jr2Setup({ events: [] }).createMachine({ on: { "workspace.lost": {} }, id: "body" });
  const repos = { app: "https://example.test/app.git" };
  const machine = workspace(body, { repos, egress: ["github.com", { host: "pypi.org", intercept: true }] });
  assert.deepEqual(workspacePodsOf(machine)[0]?.egress, ["github.com", { host: "pypi.org", intercept: true }]);
  assert.equal(workspacePodsOf(workspace(body, { repos }))[0]?.egress, undefined, "absent: the Instance's");
  const resized = customize(machine, { resources: { limits: { memory: "4Gi" } } });
  assert.deepEqual(workspacePodsOf(resized)[0]?.egress, ["github.com", { host: "pypi.org", intercept: true }]);
  assert.throws(
    () => workspace(body, { repos, egress: ["10.0.0.5"] }),
    /^Error: workspace\(\): egress\[0\] "10\.0\.0\.5" is an address, and an address is never an entry/,
  );
  assert.throws(
    () => workspace(body, { repos, egress: "github.com" as never }),
    /^Error: workspace\(\): egress must be a list/,
  );
});

test("a host that jr2 itself calls needs no entry: a model endpoint with no key, at an address also, an MCP server with no secret, and an http Effect's target", () => {
  // The Egress list governs Workspace code alone (ADR-0084): the Custodian makes these calls, so the
  // placement refuses none of them.
  const provider = { id: "vllm", api: "openai-completions", baseUrl: "http://10.0.0.5:8000/v1" } as const;
  const config: JR2Config = { harness: { provider } };
  assert.doesNotThrow(() => secretPlacementsOf(config, walk({ workspaces: [ws({ models: ["vllm/qwen-x"] })] })));
  assert.doesNotThrow(() =>
    secretPlacementsOf(config, walk({ workspaces: [ws({ models: ["vllm/qwen-x"], egress: ["github.com:443"] })] })),
  );
  assert.doesNotThrow(() =>
    secretPlacementsOf({ ...config, egress: ["github.com"] }, walk({ instanceHarness: { models: ["vllm/qwen-x"] } })),
  );
  for (const baseUrl of ["http://localhost:8000/v1", "http://[fd00::5]:8000/v1"]) {
    const local: JR2Config = { harness: { provider: { id: "vllm", api: "openai-completions", baseUrl } } };
    assert.doesNotThrow(() => secretPlacementsOf(local, walk({ workspaces: [ws({ models: ["vllm/q"] })] })), baseUrl);
  }
  // A catalog gateway with no key held.
  assert.doesNotThrow(() =>
    secretPlacementsOf(
      { harness: { catalog: { anthropic: { baseUrl: "https://llm.example.com" } } } },
      walk({ workspaces: [ws({ models: ["anthropic/claude-sonnet-4-6"] })] }),
    ),
  );
  // An MCP server with no secret, which an Agent there names.
  const mcp: JR2Config = { mcp: { orders: { url: "http://mcp.example.com:9000/mcp" } } };
  assert.doesNotThrow(() =>
    secretPlacementsOf(
      mcp,
      walk({ workspaces: [ws({ mcp: [{ slot: "coder", path: [], entry: { server: "orders", tools: ["list"] } }] })] }),
    ),
  );
  // An http Effect of the Workspace's Effector, with a secret and with none.
  const effect = (name: string, host: string, secrets: string[]) =>
    ({
      name,
      path: [],
      route: [],
      kind: "http",
      placement: "sandbox",
      method: "POST",
      target: { scheme: "https", host, port: 443 },
      secrets,
      idempotent: false,
      file: true,
      timeoutMs: 30_000,
    }) as CarriedEffect;
  const effector = walk({
    workspaces: [
      ws({ effects: [effect("notify", "hooks.example.com", []), effect("upload", "s3.example.com", ["S3"])] }),
    ],
  });
  assert.doesNotThrow(() => secretPlacementsOf({ secrets: [{ name: "S3", value: "a-long-enough-key" }] }, effector));
});

test("an http Effect whose secret sits in its url and in its auth is accepted: the Effector holds the value once (ADR-0068)", () => {
  const body = (actors: Record<string, unknown>) =>
    workspace(
      jr2Setup({ events: [], actors: actors as never }).createMachine({ on: { "workspace.lost": {} }, id: "b" }),
      { repos: { app: "https://example.test/app.git" } },
    );
  const config: JR2Config = { secrets: [{ name: "tg", value: "a-long-enough-key" }] };
  const inUrl = http({
    method: "POST",
    url: text`https://api.telegram.org/bot${secret("tg")}/sendMessage`,
    body: file("m"),
  });
  const w = placementWalkOf([{ name: "ticket", machine: body({ notify: inUrl }) }]);
  assert.deepEqual(w.workspaces[0]!.pod.effects[0], { ...w.workspaces[0]!.pod.effects[0], urlSecrets: ["tg"] });
  assert.doesNotThrow(() => secretPlacementsOf(config, w));
  const both = http({
    method: "POST",
    url: text`https://api.telegram.org/bot${secret("tg")}/sendMessage`,
    body: file("m"),
    auth: bearer(secret("tg")),
  });
  const same = placementWalkOf([{ name: "ticket", machine: body({ notify: both }) }]);
  assert.equal((same.workspaces[0]!.pod.effects[0] as { urlSecrets?: string[] }).urlSecrets, undefined);
  assert.deepEqual(
    secretPlacementsOf(config, same).sandbox[0]!.secrets.map((s) => s.name),
    ["tg"],
  );
});

test("the host and port of an SSH Repo url: 22 by default", () => {
  assert.deepEqual(sshHostOf("git@github.com:acme/app.git"), { host: "github.com", port: 22 });
  assert.deepEqual(sshHostOf("ssh://git@git.example.com:2222/acme/lib.git"), { host: "git.example.com", port: 2222 });
  assert.equal(sshHostOf("https://github.com/acme/app.git"), undefined);
  assert.deepEqual(sshHostOf("git+ssh://GitHub.com/acme/app"), { host: "github.com", port: 22 });
  // git accepts `ssh+git://` beside `git+ssh://`.
  assert.deepEqual(sshHostOf("ssh+git://git.example.com/x"), { host: "git.example.com", port: 22 });
  // git's scp form with a host in brackets.
  assert.deepEqual(sshHostOf("git@[fd00::1]:acme/app.git"), { host: "fd00::1", port: 22 });
});
