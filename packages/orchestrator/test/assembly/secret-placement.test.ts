// Where a secret goes (ADR-0059, ADR-0068): naming is placement on both sides. A Workspace's pod gets
// the Held secrets its `workspace()` lists and the model keys its Agents' providers read; the
// Instance Harness its `"none"` Agents' model keys only; the Instance Effector what its Effects name
// with `secret("name")`. `hosts` is the binding and never the placement. Both is both; neither goes
// nowhere.

import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { JR2Config } from "../../src/config/config.ts";
import { heldSecretsOf, workspaceHeldPod } from "../../src/config/held-secrets.ts";
import {
  partsOf,
  placedEffectsOf,
  workspacePodsOf,
  type CarriedEffect,
  type WorkspacePod,
} from "../../src/authoring/parts.ts";
import { http } from "../../src/effects/http-effect.ts";
import { basic, bearer, file, secret, text } from "../../src/effects/http-parts.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { workspace } from "../../src/authoring/workspace.ts";
import { pool, source } from "../../src/authoring/pool.ts";
import { fromPromise, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { mcp } from "../../src/effects/mcp-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { placementWalkOf } from "../../src/assembly/assembly-checks.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import {
  refuseEffectSecrets,
  secretPlacementsOf,
  storedValueLength,
  storedValueSha256,
  type PlacedEffect,
  type PlacementWalk,
} from "../../src/assembly/secret-placement.ts";

const VALUE = "a-long-enough-secret-value";

/** A Kubernetes Secret, as `jr2.config.ts` refers to one. */
const key = (name: string) => ({ secretRef: { name } });
/** The entries of `secrets` that the tokens of a test's `git.credentials` name. */
const tokens = (...names: string[]) => names.map((name) => ({ name, value: VALUE }));

const httpEffect = (name: string, secrets: string[], extra: Partial<CarriedEffect> = {}): PlacedEffect => ({
  workflow: "ticket",
  effect: {
    name,
    path: [],
    route: [],
    kind: "http",
    placement: "instance",
    method: "POST",
    target: { scheme: "https", host: "jira.example.com", port: 443 },
    secrets,
    idempotent: false,
    timeoutMs: 30_000,
    ...extra,
  } as CarriedEffect,
});

const ws = (pod: Partial<WorkspacePod> = {}, workflow = "ticket") => ({
  workflow,
  pod: { path: [], route: [], secrets: [], models: [], effects: [], bindings: {}, ...pod } as WorkspacePod,
});

const walk = (w: Partial<PlacementWalk>): PlacementWalk => ({ effects: [], workspaces: [], ...w });

const heldIn = (out: ReturnType<typeof secretPlacementsOf>, pod: string) => out.held.find((p) => p.pod === pod)?.names;
const ROOT = workspaceHeldPod({ workflow: "ticket", route: [] });

test("a Workspace holds what its workspace() lists and its Agents' providers claim; the Instance Harness its 'none' Agents' keys only", () => {
  const config: JR2Config = {
    secrets: [
      { name: "ANTHROPIC_API_KEY", value: VALUE },
      { name: "OPENAI_API_KEY", value: VALUE },
      { name: "JIRA_TOKEN", value: VALUE, hosts: ["jira.example.com"] },
      { name: "GATEWAY_KEY", value: VALUE, hosts: ["gw.example.com"] },
    ],
  };
  const out = secretPlacementsOf(
    config,
    walk({
      workspaces: [ws({ secrets: ["JIRA_TOKEN"], models: ["anthropic/claude-sonnet-4-6"] })],
      instanceHarness: { models: ["openai/gpt-5"] },
    }),
  );
  assert.deepEqual(heldIn(out, ROOT), ["ANTHROPIC_API_KEY", "JIRA_TOKEN"]);
  assert.deepEqual(heldIn(out, "instance"), ["OPENAI_API_KEY"], "a 'none' Agent's provider key, and nothing else");
  assert.deepEqual([...out.claimed].sort(), ["ANTHROPIC_API_KEY", "JIRA_TOKEN", "OPENAI_API_KEY"]);
  assert.deepEqual(out.report, [
    'secret ANTHROPIC_API_KEY: Held in Workspace of workflow "ticket"',
    "secret OPENAI_API_KEY: Held in the Instance Harness",
    'secret JIRA_TOKEN: Held in Workspace of workflow "ticket"',
    'Workspace of workflow "ticket": Custodian holds ANTHROPIC_API_KEY (provider), JIRA_TOKEN',
    "the Instance Harness: Custodian holds OPENAI_API_KEY (provider)",
  ]);
  // `hosts` is the binding, never the placement: an entry with hosts that nothing names goes nowhere.
  assert.deepEqual(out.warnings, [
    "secrets[3] (GATEWAY_KEY) is named by nothing; goes nowhere — no workspace() lists it, no Agent's provider " +
      "reads it, no Effect or Hook names it, and no git.credentials entry does (ADR-0059, ADR-0068)",
  ]);
});

test("a model key only an Effect names is an Effect secret and no Custodian's — with one default host or none", () => {
  // The verifier's two cases: HF_TOKEN has one default host, AZURE_OPENAI_API_KEY none. Neither is
  // claimed by a provider an Agent names, so neither is Held, and R5 never fires for either.
  const config: JR2Config = {
    secrets: [
      { name: "HF_TOKEN", value: VALUE },
      { name: "AZURE_OPENAI_API_KEY", value: VALUE },
    ],
  };
  const out = secretPlacementsOf(
    config,
    walk({
      effects: [httpEffect("call", ["HF_TOKEN", "AZURE_OPENAI_API_KEY"])],
      workspaces: [ws({ models: ["anthropic/claude-sonnet-4-6"] })],
      instanceHarness: { models: ["anthropic/claude-haiku-4-5"] },
    }),
  );
  assert.deepEqual(out.claimed, new Set());
  assert.deepEqual(heldIn(out, ROOT), []);
  assert.deepEqual(heldIn(out, "instance"), []);
  assert.deepEqual(
    out.instance?.secrets.map((s) => s.name),
    ["HF_TOKEN", "AZURE_OPENAI_API_KEY"],
  );
  assert.deepEqual(out.report.slice(0, 2), [
    "secret HF_TOKEN: an Effect secret in the Instance Effector (ticket/call)",
    "secret AZURE_OPENAI_API_KEY: an Effect secret in the Instance Effector (ticket/call)",
  ]);
  const held = heldSecretsOf(config, out.claimed);
  assert.deepEqual(held.manifest.secrets, [], "no Custodian binds either");
});

test("both is both, reported per pod: Held where a workspace() lists it, and an Effect secret where an Effect names it", () => {
  const config: JR2Config = { secrets: [{ name: "SHARED_KEY", value: VALUE, hosts: ["gw.example.com"] }] };
  const out = secretPlacementsOf(
    config,
    walk({
      effects: [httpEffect("mirror", ["SHARED_KEY"])],
      workspaces: [ws({ secrets: ["SHARED_KEY"] }), ws({ path: ["review"], route: ["review"] })],
    }),
  );
  assert.deepEqual(out.report, [
    'secret SHARED_KEY: Held in Workspace of workflow "ticket" and an Effect secret in the Instance Effector (ticket/mirror)',
    'Workspace of workflow "ticket": Custodian holds SHARED_KEY',
    'Workspace of workflow "ticket" → "review": Custodian holds nothing',
    "the Instance Effector: holds SHARED_KEY",
  ]);
  assert.deepEqual(heldIn(out, workspaceHeldPod({ workflow: "ticket", route: ["review"] })), []);
  assert.deepEqual(out.instance?.values, { SHARED_KEY: VALUE });
});

test("a model key a workspace() lists and its provider claims is redundant, and said to be", () => {
  const out = secretPlacementsOf(
    { secrets: [{ name: "ANTHROPIC_API_KEY", value: VALUE }] },
    walk({ workspaces: [ws({ secrets: ["ANTHROPIC_API_KEY"], models: ["anthropic/claude-sonnet-4-6"] })] }),
  );
  assert.deepEqual(heldIn(out, ROOT), ["ANTHROPIC_API_KEY"]);
  assert.ok(
    out.report.includes(
      'Workspace of workflow "ticket": secrets lists ANTHROPIC_API_KEY, which its Agents\' provider claims already — redundant',
    ),
  );
});

test("the entry that harness.provider.secret names is claimed by an Agent that names the provider, and goes nowhere when none does", () => {
  const config: JR2Config = {
    secrets: [{ name: "VLLM_KEY", value: VALUE }],
    harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "https://llm.lan/v1", secret: "VLLM_KEY" } },
  };
  const used = secretPlacementsOf(
    config,
    walk({ workspaces: [ws({ models: ["vllm/qwen"] })], instanceHarness: { models: [] } }),
  );
  assert.deepEqual(heldIn(used, ROOT), ["VLLM_KEY"]);
  assert.deepEqual(heldIn(used, "instance"), []);
  const unused = secretPlacementsOf(config, walk({ workspaces: [ws({ models: ["anthropic/x"] })] }));
  assert.deepEqual(unused.claimed, new Set());
  assert.match(unused.warnings[0] ?? "", /^secrets\[0\] \(VLLM_KEY\) is named by nothing; goes nowhere/);
});

test("a git token is a name of secrets: its source goes to what clones and pushes, and an Effector holds no Effect secret of it (ADR-0051)", () => {
  const fromSecret = { secretKeyRef: { name: "github", key: "token" } };
  const config: JR2Config = {
    secrets: [
      { name: "READ", valueFrom: fromSecret },
      { name: "PUSH", value: VALUE },
      { name: "SPARE", value: VALUE },
    ],
    git: {
      credentials: [
        { match: "github.com/", token: "READ", push: { token: "PUSH" } },
        { match: "gitlab.com/", token: "READ" },
      ],
    },
  };
  const lookups = { secretKeys: () => ["token"], valueLength: () => 40 };
  const out = secretPlacementsOf(config, walk({ workspaces: [ws()] }), lookups);
  assert.deepEqual(
    [...out.gitTokens],
    [
      ["READ", { kind: "secret", secret: "github", key: "token" }],
      ["PUSH", { kind: "literal", value: VALUE }],
    ],
  );
  assert.deepEqual(out.claimed, new Set(), "no Custodian holds one, so no Stand-in of it exists");
  assert.equal(out.instance, undefined);
  assert.deepEqual(out.report.slice(0, 2), [
    'secret READ: a git token of git.credentials "github.com/", git.credentials "gitlab.com/"',
    'secret PUSH: a git token of git.credentials "github.com/"',
  ]);
  assert.deepEqual(
    out.warnings.map((w) => w.slice(0, 40)),
    ["secrets[2] (SPARE) is named by nothing; g"].map((w) => w.slice(0, 40)),
  );

  // Nothing clones with no Workspace: the token is read from nowhere, and a warning says so.
  const idle = secretPlacementsOf(config, walk({}), { secretKeys: () => undefined });
  assert.equal(idle.gitTokens.size, 0);
  assert.match(
    idle.warnings[0]!,
    /^secrets\[0\] \(READ\) goes nowhere: only git\.credentials names it, and no registered Machine has a Workspace/,
  );

  // The rules of each other secret: an unset value, an absent Secret, a value too short to scrub.
  const one = (entry: NonNullable<JR2Config["secrets"]>[number]): JR2Config => ({
    secrets: [entry],
    git: { credentials: [{ match: "*", token: entry.name }] },
  });
  const up = (c: JR2Config, l = lookups) => secretPlacementsOf(c, walk({ workspaces: [ws()] }), l);
  assert.throws(() => up(one({ name: "READ", value: undefined })), /secrets\[0\].*READ has neither/s);
  assert.throws(
    () => up(one({ name: "READ", valueFrom: fromSecret }), { ...lookups, secretKeys: () => undefined as never }),
    /names Secret "github", which does not exist/,
  );
  assert.throws(
    () => up(one({ name: "READ", valueFrom: fromSecret }), { ...lookups, valueLength: () => 4 }),
    /secrets\[0\] \(READ\) is a git token shorter than 8 characters/,
  );
});

test("a workspace() that lists a name the secrets list does not hold is refused with the line to add", () => {
  assert.throws(
    () => refuseEffectSecrets({ secrets: [] }, walk({ workspaces: [ws({ secrets: ["JIRA_TOKEN"] })] })),
    /a workspace\(\) lists secrets: \["JIRA_TOKEN"\].*secrets: \[\{ name: "JIRA_TOKEN", value: process\.env\.JIRA_TOKEN, hosts/,
  );
});

test("two Workspaces that would share a pod key are refused, never one pod (ADR-0059)", () => {
  // One pod key for two Workspaces would place one Workspace's secrets in the other's pod.
  const config: JR2Config = { secrets: [{ name: "JIRA_TOKEN", value: VALUE, hosts: ["jira.example.com"] }] };
  const twice = { path: undefined, route: [{ inline: "xstate.invoke.0.w.a" }] } as Partial<WorkspacePod>;
  assert.throws(
    () => secretPlacementsOf(config, walk({ workspaces: [ws({ ...twice, secrets: ["JIRA_TOKEN"] }), ws(twice)] })),
    /two Workspaces share the pod key ws-[0-9a-f]{16} .*cannot keep their secrets apart/,
  );
});

test("a workspace() reached through another workspace()'s body shares its route, and jr2 up refuses the Machine with the fix, with or without a secret (ADR-0059)", () => {
  const repos = { app: "https://example.test/app.git" };
  const body = jr2Setup({ events: [] }).createMachine({ on: { "workspace.lost": {} }, id: "body" });
  const workers = pool(workspace(body, { repos }), {
    source: source<{ id: string }>({ next: fromPromise(async () => null) }),
    itemId: (i) => i.id,
  });
  const shapes = {
    "workspace(workspace(...))": workspace(workspace(body, { repos }), { repos }),
    "workspace(pool(workspace(...)))": workspace(workers, { repos }),
  };
  for (const [shape, root] of Object.entries(shapes)) {
    const placed = placementOf("w", root);
    assert.deepEqual(
      placed.workspaces.map((w) => w.pod.route),
      [[], []],
      `${shape}: a wrapper's body adds no hop`,
    );
    assert.throws(
      () => secretPlacementsOf({}, placed),
      (e: Error) =>
        e.message.includes("two Workspaces share the pod key") &&
        e.message.includes("one is reached through the other's body") &&
        e.message.includes("actors: { <name>: workspace(...) }"),
      shape,
    );
  }
  // The fix the refusal names: the inner workspace() under a key of a plain Machine's actors, that
  // Machine the outer one's body. Each Workspace then has a pod of its own.
  const plain = jr2Setup({ events: [], actors: { inner: workspace(body, { repos }) } }).createMachine({
    on: { "workspace.lost": {} },
    id: "plain",
  });
  const fixed = secretPlacementsOf({}, placementOf("w", workspace(plain, { repos })));
  const keys = fixed.held.map((p) => p.pod);
  assert.equal(new Set(keys).size, 2, `two pod keys: ${keys.join(", ")}`);
});

test("an Effect secret shorter than 8 characters is refused, and says why", () => {
  assert.throws(
    () =>
      secretPlacementsOf(
        { secrets: [{ name: "jira", value: "short" }] },
        walk({ effects: [httpEffect("comment", ["jira"])] }),
      ),
    /secrets\[0\] \(jira\) is an Effect secret shorter than 8 characters.*match ordinary text/,
  );
  // A Held-only secret is not scrubbed by an Effector: the rule is the Effect secret's.
  assert.doesNotThrow(() =>
    secretPlacementsOf(
      { secrets: [{ name: "K", value: "short", hosts: ["a.example"] }] },
      walk({ workspaces: [ws({ secrets: ["K"] })] }),
    ),
  );
});

test("a valueFrom Effect secret shorter than 8 characters is refused as a literal is, by its length alone", () => {
  const config: JR2Config = { secrets: [{ name: "jira", valueFrom: { secretKeyRef: { name: "team", key: "jira" } } }] };
  const effects = [httpEffect("c", ["jira"])];
  const lookups = (length: number) => ({ secretKeys: () => ["jira"], valueLength: () => length });
  assert.throws(
    () => secretPlacementsOf(config, walk({ effects }), lookups(7)),
    /secrets\[0\] \(jira\) is an Effect secret shorter than 8 characters.*match ordinary text/,
  );
  assert.doesNotThrow(() => secretPlacementsOf(config, walk({ effects }), lookups(8)));
  // A Held-only reference is not scrubbed by an Effector: the rule is the Effect secret's.
  assert.doesNotThrow(() =>
    secretPlacementsOf(
      { secrets: [{ name: "K", valueFrom: { secretKeyRef: { name: "team", key: "k" } }, hosts: ["a.example"] }] },
      walk({ workspaces: [ws({ secrets: ["K"] })] }),
      { secretKeys: () => ["k"], valueLength: () => 3 },
    ),
  );
});

test("a stored value is measured as the Effector reads its file: bytes, one trailing newline off", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  assert.equal(storedValueLength(b64("1234567")), 7);
  assert.equal(storedValueLength(b64("1234567\n")), 7, "kubectl --from-file keeps the newline; the Effector drops it");
  assert.equal(storedValueLength(b64("1234567\r\n")), 7);
  assert.equal(storedValueLength(b64("1234567\n\n")), 8, "only one");
  assert.equal(storedValueLength(b64("é1234567")), 9, "bytes, as Go's len");
  // A `token` Hook's digest is of the same trimmed value: the header that a service sends has no newline.
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  assert.equal(storedValueSha256(b64("gl-token-value\n")), sha("gl-token-value"));
  assert.equal(storedValueSha256(b64("gl-token-value")), sha("gl-token-value"));
});

test("an Effect that names a secret the list does not hold is refused with the line to add", () => {
  assert.throws(
    () => secretPlacementsOf({ secrets: [] }, walk({ effects: [httpEffect("comment", ["jira-token"])] })),
    /"comment" names secret\("jira-token"\).*secrets: \[\{ name: "jira-token", value: process\.env\.JIRA_TOKEN \}\]/,
  );
});

test("a valueFrom Effect secret is a reference: its Secret and key must exist, and its value is never read", () => {
  const config: JR2Config = { secrets: [{ name: "jira", valueFrom: { secretKeyRef: { name: "team", key: "jira" } } }] };
  const effects = [httpEffect("c", ["jira"])];
  assert.throws(
    () => secretPlacementsOf(config, walk({ effects }), { secretKeys: () => undefined }),
    /names Secret "team", which does not exist/,
  );
  const out = secretPlacementsOf(config, walk({ effects }), { secretKeys: () => ["jira"] });
  assert.deepEqual(out.instance?.secrets, [{ name: "jira", source: { kind: "secret", secret: "team", key: "jira" } }]);
  assert.deepEqual(out.instance?.values, {});
});

test("the Instance Effector's targets and its longest timeout come from the Effects placed there", () => {
  const out = secretPlacementsOf(
    { secrets: [{ name: "jira", value: VALUE }] },
    walk({
      effects: [
        httpEffect("a", ["jira"]),
        httpEffect("b", ["jira"], { timeoutMs: 120_000 }),
        httpEffect("c", [], {
          target: { scheme: "http", host: "echo.seed.svc", port: 8080 },
        } as Partial<CarriedEffect>),
      ],
    }),
  );
  assert.deepEqual(out.instance?.targets, [
    { scheme: "https", host: "jira.example.com", port: 443, secrets: ["jira"] },
    { scheme: "http", host: "echo.seed.svc", port: 8080, secrets: [] },
  ]);
  assert.equal(out.instance?.longestTimeoutMs, 120_000);
  assert.deepEqual(out.instance?.effects, ["ticket/a", "ticket/b", "ticket/c"]);
});

test("one name listed twice is refused", () => {
  assert.throws(
    () =>
      secretPlacementsOf(
        {
          secrets: [
            { name: "x", value: VALUE },
            { name: "x", value: VALUE },
          ],
        },
        walk({}),
      ),
    /secrets\[1\]\.name x is listed twice/,
  );
});

test("the hover text of `secrets` and `SecretEntry` states the rule these tests hold: naming places, `hosts` binds", async () => {
  // A user reads the config's doc comments, not this file. `JR2Config.secrets` once said "a Held
  // secret where it has `hosts`" after naming became the placement (ADR-0059) — a user who added `hosts`
  // for a Held secret got one that went nowhere (the GATEWAY_KEY case above).
  const source = await readFile(new URL("../../src/config/config.ts", import.meta.url), "utf8");
  const docBefore = (marker: string): string => {
    const at = source.indexOf(marker);
    assert.ok(at > 0, `config.ts still has ${marker}`);
    const open = source.lastIndexOf("/**", at);
    return source.slice(open, at).replace(/\s*\*\s*/g, " ");
  };
  for (const doc of [docBefore("  secrets?: readonly SecretEntry[];"), docBefore("export type SecretEntry = {")]) {
    assert.doesNotMatch(doc, /Held secret (?:where|when|if) it has `hosts`/);
    assert.match(doc, /`hosts`[^.]*binding, never (?:its|the) placement/);
    assert.match(doc, /`workspace\(\)`/, "it names what places a Held secret");
    assert.match(doc, /secret\("name"\)/, "it names what places an Effect secret");
  }
});

// --- The placement in the Workspace's Effector (ADR-0067, ADR-0068, ADR-0051) ----------------------------

/** An http whose body is a Worktree file (ADR-0067): placed in the Effector of its Workspace's Custodian. */
const fileBodyHttp = (name: string, secrets: string[]): CarriedEffect =>
  ({
    name,
    path: [],
    route: [],
    kind: "http",
    file: true,
    placement: "sandbox",
    method: "PUT",
    target: { scheme: "https", host: "files.example.com", port: 443 },
    secrets,
    idempotent: false,
    timeoutMs: 30_000,
  }) as CarriedEffect;
const credentialed = (name: string, secrets: string[]): CarriedEffect =>
  ({
    name,
    path: [],
    route: [],
    kind: "command",
    placement: "sandbox",
    argv: ["terraform", "apply"],
    timeoutMs: 60_000,
    secrets,
    commit: true,
  }) as CarriedEffect;
/** A command that a Command pod runs with no secret, or with what `of` adds (ADR-0067, ADR-0068). */
const inAPod = (
  name: string,
  of: Partial<Pick<Extract<CarriedEffect, { kind: "command" }>, "pin" | "commit" | "files" | "worktree" | "secrets">>,
): CarriedEffect =>
  ({
    name,
    path: [],
    route: [],
    kind: "command",
    placement: "sandbox",
    argv: ["pnpm", "test"],
    timeoutMs: 60_000,
    ...of,
  }) as CarriedEffect;
const pusher = (name: string, extra: Partial<Extract<CarriedEffect, { kind: "push" }>> = {}): CarriedEffect =>
  ({
    name,
    path: [],
    route: [],
    kind: "push",
    placement: "sandbox",
    sign: false,
    squash: false,
    force: false,
    pin: false,
    secrets: [],
    timeoutMs: 300_000,
    ...extra,
  }) as CarriedEffect;
const placedIn = (
  effects: CarriedEffect[],
  bindings: Record<string, string | undefined> = { app: "https://github.com/ourorg/app.git" },
) => {
  const pod = ws({ effects, bindings });
  return walk({ effects: effects.map((effect) => ({ workflow: "ticket", effect })), workspaces: [pod] });
};

test("jr2 up refuses an http whose body is a Worktree file and that no workspace() invokes, naming the fix (ADR-0067)", () => {
  const config: JR2Config = { secrets: [{ name: "files", value: VALUE }] };
  const outside: PlacementWalk = {
    effects: [{ workflow: "w", effect: fileBodyHttp("report", ["files"]) }],
    workspaces: [],
  };
  assert.throws(
    () => refuseEffectSecrets(config, outside),
    /workflow "w": the http Effect "report" sends a Worktree file as its body, and no workspace\(\) invokes it .*invoke it from a workspace\(\)'s body, or send a json or text body/,
  );
  assert.throws(() => secretPlacementsOf(config, outside), /no workspace\(\) invokes it/);
  assert.doesNotThrow(() => refuseEffectSecrets(config, placedIn([fileBodyHttp("report", ["files"])])));
});

test("jr2 up refuses a push and a credentialed command in a Workspace with no Repo Slot, by reason; a file-body http stays (ADR-0051)", () => {
  const config: JR2Config = {
    secrets: [
      { name: "aws", value: VALUE },
      { name: "files", value: VALUE },
    ],
  };
  const slotless = (effects: CarriedEffect[]) => {
    const pod = ws({ effects, noSlot: true });
    return walk({ effects: effects.map((effect) => ({ workflow: "ticket", effect })), workspaces: [pod] });
  };
  for (const check of [refuseEffectSecrets, secretPlacementsOf]) {
    assert.throws(
      () => check(config, slotless([pusher("publish")])),
      /workflow "ticket": push "publish" runs in Workspace of workflow "ticket", which has no Repo Slot: a push publishes a Repo Slot's branch, and there is none/,
    );
    assert.throws(
      () => check(config, slotless([credentialed("deploy", ["aws"])])),
      /command "deploy" runs in Workspace of workflow "ticket", which has no Repo Slot: a command with an Effect secret runs against one commit .*write `worktree: false`.*in `files`/,
    );
    // A `pin` chooses a commit, with a secret or with none: only a Repo Slot can fix it.
    for (const secrets of [undefined, ["aws"]]) {
      assert.throws(
        () =>
          check(
            config,
            slotless([inAPod("tests", { pin: true, commit: true, files: ["x"], ...(secrets ? { secrets } : {}) })]),
          ),
        /command "tests" runs in Workspace of workflow "ticket", which has no Repo Slot: a command with `pin: true` runs against one commit of a Repo Slot, and there is none — declare one: repos: \{ app: "<url>" \}/,
      );
    }
    // The two forms that run against no commit (ADR-0067), and `files` with no secret.
    for (const of of [
      { secrets: ["aws"], worktree: false as const },
      { secrets: ["aws"], files: ["config.json"] },
      { files: ["report.json"] },
      { files: ["note.txt"], worktree: false as const },
    ]) {
      assert.doesNotThrow(() => check(config, slotless([inAPod("deploy", of)])), JSON.stringify(of));
    }
  }
  assert.doesNotThrow(() => refuseEffectSecrets(config, slotless([fileBodyHttp("report", ["files"])])));
  // An Open map has no binding `jr2 up` can read either, and it is not "no slot": nothing is refused.
  assert.doesNotThrow(() => refuseEffectSecrets(config, placedIn([pusher("publish")], {})));
});

test("a secret a credentialed command or a file-body http names is an Effect secret in its Workspace's Effector, never 'named by nothing'", () => {
  const config: JR2Config = {
    secrets: [
      { name: "aws", value: VALUE },
      { name: "files", value: VALUE },
    ],
  };
  const out = secretPlacementsOf(
    config,
    placedIn([credentialed("deploy", ["aws"]), fileBodyHttp("report", ["files"])]),
  );
  assert.deepEqual(out.warnings, []);
  assert.deepEqual(out.report, [
    'secret aws: an Effect secret in the Effector of Workspace of workflow "ticket" (ticket/deploy)',
    'secret files: an Effect secret in the Effector of Workspace of workflow "ticket" (ticket/report)',
    'Workspace of workflow "ticket": Custodian holds nothing',
    'Workspace of workflow "ticket": the Workspace\'s Effector holds aws, files; a Command pod runs each credentialed command, on the Sandbox Image',
  ]);
  assert.equal(out.instance, undefined, "nothing is placed in the Instance Effector");
  const plan = out.sandbox[0]!;
  assert.equal(plan.pod, ROOT);
  assert.deepEqual(
    plan.secrets.map((s) => s.name),
    ["aws", "files"],
  );
  assert.deepEqual(plan.values, { aws: VALUE, files: VALUE });
  assert.deepEqual(plan.targets, [{ scheme: "https", host: "files.example.com", port: 443, secrets: ["files"] }]);
  assert.deepEqual(plan.effects, ["ticket/deploy", "ticket/report"]);
});

test("the line of a Workspace states each Command pod with no secret and what it runs (ADR-0068)", () => {
  const lineOf = (effects: CarriedEffect[], effector?: { image: string }) => {
    const pod = ws({
      effects,
      bindings: { app: "https://github.com/ourorg/app.git" },
      ...(effector ? { effector } : {}),
    });
    const placed = walk({ effects: effects.map((effect) => ({ workflow: "ticket", effect })), workspaces: [pod] });
    return secretPlacementsOf({ secrets: [{ name: "aws", value: VALUE }] }, placed);
  };
  const plain = lineOf([inAPod("tests", { pin: true }), inAPod("scan", { files: ["report.json"] })]);
  assert.equal(
    plain.report.at(-1),
    'Workspace of workflow "ticket": the Workspace\'s Effector holds no Effect secret; a Command pod with no secret ' +
      "runs each command with only pin or files, on the Sandbox Image",
  );
  assert.deepEqual([plain.sandbox[0]!.commands, plain.sandbox[0]!.plainCommands], [false, true]);
  assert.deepEqual(plain.sandbox[0]!.secrets, []);
  const both = lineOf([credentialed("deploy", ["aws"]), inAPod("tests", { pin: true })], { image: "reg.example/t:1" });
  assert.equal(
    both.report.at(-1),
    'Workspace of workflow "ticket": the Workspace\'s Effector holds aws; a Command pod runs each credentialed ' +
      "command, on reg.example/t:1; a Command pod with no secret runs each command with only pin or files, on " +
      "reg.example/t:1",
  );
  assert.deepEqual([both.sandbox[0]!.commands, both.sandbox[0]!.plainCommands], [true, true]);
  // A command with a secret and a `pin` or `files` is a credentialed one.
  const one = lineOf([inAPod("deploy", { secrets: ["aws"], pin: true, files: ["config.json"] })]);
  assert.doesNotMatch(one.report.at(-1)!, /with no secret/);
});

test("a Sandbox kind's secret missing from the list, or shorter than 8 characters, is refused as an http one is", () => {
  assert.throws(
    () => refuseEffectSecrets({ secrets: [] }, placedIn([credentialed("deploy", ["aws"])])),
    /the command Effect "deploy" names secret\("aws"\).*secrets: \[\{ name: "aws", value: process\.env\.AWS \}\]/,
  );
  assert.throws(
    () =>
      refuseEffectSecrets(
        { secrets: [{ name: "files", value: "abc" }] },
        placedIn([fileBodyHttp("report", ["files"])]),
      ),
    /secrets\[0\] \(files\) is an Effect secret shorter than 8 characters/,
  );
});

test("a Workspace with no Effect placed in its Effector gets none; a credentialed command names the image of its Command pod", () => {
  const none = secretPlacementsOf({}, walk({ workspaces: [ws()] }));
  assert.deepEqual(none.sandbox, []);
  const named = secretPlacementsOf(
    { git: { credentials: [{ match: "github.com/ourorg/", token: "GH_TOKEN" }] } },
    walk({
      workspaces: [
        ws({
          effects: [pusher("publish"), credentialed("deploy", ["aws"])],
          bindings: { app: "https://github.com/ourorg/app.git" },
          effector: { image: "registry.example/tools:1" },
        }),
      ],
    }),
  );
  assert.equal(named.sandbox[0]?.image, "registry.example/tools:1");
  assert.match(
    named.report.at(-1)!,
    /the Workspace's Effector holds no Effect secret; a Command pod runs each credentialed command, on registry\.example\/tools:1; pushes Repo Slot "app" with git\.credentials "github\.com\/ourorg\/"/,
  );
});

test("a push is its Repo Slot and the entry its url matches; no credential rides the Workspace's plan (ADR-0051)", () => {
  const config: JR2Config = {
    secrets: tokens("OTHER", "GH_TOKEN"),
    git: {
      credentials: [
        { match: "github.com/other/", token: "OTHER" },
        {
          match: "github.com/ourorg/",
          token: "GH_TOKEN",
          push: { sshKey: key("deploy-key") },
          sign: { sshKey: key("signing-key"), name: "jr2 bot", email: "bot@example.test" },
        },
      ],
    },
  };
  const out = secretPlacementsOf(
    config,
    placedIn([pusher("publish", { sign: true })], { app: "git@github.com:ourorg/app.git" }),
  );
  const plan = out.sandbox[0]!;
  assert.deepEqual(plan.pushes, [
    { slot: "app", sign: true, url: "git@github.com:ourorg/app.git", match: "github.com/ourorg/", signingKey: true },
  ]);
  assert.deepEqual(plan.secrets, [], "the push credential is not one of the Workspace's secrets");
  assert.equal(plan.commands, false);
  // A slot the run or a customize() binds: the provision matches its url, and the report says so.
  const perRun = secretPlacementsOf(
    { secrets: tokens("T"), git: { credentials: [{ match: "*", token: "T" }] } },
    placedIn([pusher("publish")], { app: undefined }),
  );
  assert.deepEqual(perRun.sandbox[0]!.pushes, [{ slot: "app", sign: false }]);
  assert.match(
    perRun.report.at(-1)!,
    /pushes Repo Slot "app" with the git\.credentials entry its url matches at provision/,
  );
  // A credentialed command sets `commands` in the plan of its Workspace: it runs in a Command pod (ADR-0068).
  const cmd = secretPlacementsOf(
    { secrets: [{ name: "aws", value: VALUE }] },
    placedIn([credentialed("deploy", ["aws"])]),
  );
  assert.equal(cmd.sandbox[0]!.commands, true);
});

test("a push whose entry carries a signing key says so, signed or not, because the provision projects the entry's whole push Secret (ADR-0051, ADR-0085)", () => {
  const signing = { sshKey: key("signing-key"), name: "jr2 bot", email: "bot@example.test" };
  const config: JR2Config = {
    secrets: tokens("T"),
    git: {
      credentials: [
        { match: "github.com/plain/", token: "T" },
        { match: "github.com/ourorg/", token: "T", sign: signing },
      ],
    },
  };
  const unsigned = secretPlacementsOf(
    config,
    placedIn([pusher("publish")], { app: "https://github.com/ourorg/app.git" }),
  );
  assert.deepEqual(unsigned.sandbox[0]!.pushes, [
    {
      slot: "app",
      sign: false,
      url: "https://github.com/ourorg/app.git",
      match: "github.com/ourorg/",
      signingKey: true,
    },
  ]);
  const plain = secretPlacementsOf(config, placedIn([pusher("publish")], { app: "https://github.com/plain/app.git" }));
  assert.deepEqual(plain.sandbox[0]!.pushes, [
    { slot: "app", sign: false, url: "https://github.com/plain/app.git", match: "github.com/plain/" },
  ]);
  // A slot that the provision matches can match the entry with the key.
  const perRun = secretPlacementsOf(config, placedIn([pusher("publish")], { app: undefined }));
  assert.deepEqual(perRun.sandbox[0]!.pushes, [{ slot: "app", sign: false, signingKey: true }]);
  const noKey = secretPlacementsOf(
    { secrets: tokens("T"), git: { credentials: [{ match: "*", token: "T" }] } },
    placedIn([pusher("publish")], { app: undefined }),
  );
  assert.deepEqual(noKey.sandbox[0]!.pushes, [{ slot: "app", sign: false }]);
});

test("jr2 up refuses a push with no matching entry, an entry with no credential, http, and sign with no sign field — each with a fix that works", () => {
  assert.throws(
    () =>
      refuseEffectSecrets(
        { git: { credentials: [{ match: "github.com/other/", token: "T" }] } },
        placedIn([pusher("publish")]),
      ),
    /push "publish" pushes Repo Slot "app" \(https:\/\/github\.com\/ourorg\/app\.git\), and no git\.credentials entry matches "github\.com\/ourorg\/app".*credentials: \[\{ match: "github\.com\/ourorg\/", token:/,
  );
  assert.throws(
    () => refuseEffectSecrets({ git: { credentials: [{ match: "*" }] } }, placedIn([pusher("publish")])),
    /entry "\*" holds no credential a push over https can spend — an entry with none admits a clone, never a push; add push: \{ token:/,
  );
  assert.throws(
    () =>
      refuseEffectSecrets(
        { git: { credentials: [{ match: "*", token: "T" }] } },
        placedIn([pusher("publish")], { app: "git@github.com:ourorg/app.git" }),
      ),
    /over ssh can spend; add sshKey: \{ secretRef: \{ name: "<a Secret with identity and known_hosts>" \} \} to it/,
  );
  assert.throws(
    () =>
      refuseEffectSecrets(
        { git: { credentials: [{ match: "*", token: "T" }] } },
        placedIn([pusher("publish", { sign: true })]),
      ),
    /push "publish" pushes .* signed, and git\.credentials entry "\*" holds no sign field — add sign: \{ sshKey: .*name: .*email:/,
  );
  assert.throws(
    () =>
      refuseEffectSecrets(
        { git: { credentials: [{ match: "*", token: "T" }] } },
        placedIn([pusher("publish")], { app: "/srv/app.git" }),
      ),
    /a local path — jr2 never pushes to one/,
  );
  // A token over http (a defect found in review): jr2 up accepted it and the Effector refused every push.
  // Refused here; the fix it names — the https url — is accepted.
  for (const credentials of [[{ match: "*", token: "T" }], [{ match: "*", push: { token: "T" } }]]) {
    assert.throws(
      () =>
        refuseEffectSecrets(
          { git: { credentials } },
          placedIn([pusher("publish")], { app: "http://git.example.com/acme/app.git" }),
        ),
      /pushes Repo Slot "app" \(http:\/\/git\.example\.com\/acme\/app\.git\) over http:\/\/, and jr2 sends a push credential over https or ssh only .*bind the slot to the https url/,
    );
    assert.doesNotThrow(() =>
      refuseEffectSecrets(
        { git: { credentials } },
        placedIn([pusher("publish")], { app: "https://git.example.com/acme/app.git" }),
      ),
    );
  }
  // An ssh key over http cannot be spent either.
  assert.throws(
    () =>
      refuseEffectSecrets(
        { git: { credentials: [{ match: "*", sshKey: key("k") }] } },
        placedIn([pusher("publish")], { app: "http://git.example.com/acme/app.git" }),
      ),
    /over http:\/\/, .*bind the slot to the ssh url \(git\.credentials entry "\*" then pushes with its ssh key\)/,
  );
  assert.doesNotThrow(() =>
    refuseEffectSecrets(
      { git: { credentials: [{ match: "*", sshKey: key("k") }] } },
      placedIn([pusher("publish")], { app: "git@git.example.com:acme/app.git" }),
    ),
  );
  // A slot the run or a customize() binds is not refused at jr2 up: the provision checks its url
  // by the same rule (ADR-0051).
  for (const config of [{}, { git: { credentials: [{ match: "*", token: "T" }] } }]) {
    assert.doesNotThrow(() => refuseEffectSecrets(config, placedIn([pusher("publish")], { app: undefined })));
  }
});

test("jr2 up accepts a credentialed command beside a GPG-signing push: the Workspace's Effector keeps them apart in time (ADR-0068)", () => {
  // ADR-0068 rule 2: the Effector's one lock keeps a GPG push and a credentialed command from being
  // live together, so jr2 up refuses neither the pair nor a per-run slot beside a GPG entry.
  const config: JR2Config = {
    secrets: tokens("aws", "T"),
    git: {
      credentials: [
        {
          match: "github.com/ourorg/",
          token: "T",
          sign: { gpgKey: key("k"), name: "jr2 bot", email: "bot@example.test" },
        },
      ],
    },
  };
  const both = [credentialed("deploy", ["aws"]), pusher("publish", { sign: true })];
  assert.doesNotThrow(() => refuseEffectSecrets(config, placedIn(both)));
  assert.doesNotThrow(() => refuseEffectSecrets(config, placedIn(both, { app: undefined })));
  const plan = secretPlacementsOf(config, placedIn(both)).sandbox[0]!;
  assert.equal(plan.commands, true);
  assert.deepEqual(
    plan.pushes.map((p) => p.sign),
    [true],
  );
});

test("a file-body http no workspace() invokes is refused by its path, though a workspace() of the same workflow holds a file-body http of the same slot name", () => {
  const report = () =>
    http({ method: "PUT", url: "https://files.example.com/r", body: file("r"), auth: bearer(secret("files")) });
  const inner = jr2Setup({ events: [], actors: { report: report() } }).createMachine({
    on: { "workspace.lost": {} },
    id: "inner",
  });
  const outer = jr2Setup({
    events: [],
    actors: {
      report: report(),
      ws: workspace(inner, { repos: { app: "https://example.test/app.git" } }),
    },
  }).createMachine({ id: "outer" });
  const placed = placementOf("w", outer);
  assert.deepEqual(
    placed.effects.map((p) => p.effect.name),
    ["report", "report"],
    "setup: the walk carries both, the outer one and the Workspace's",
  );
  const config: JR2Config = { secrets: [{ name: "files", value: VALUE }] };
  assert.throws(
    () => refuseEffectSecrets(config, placed),
    /workflow "w": the http Effect "report" sends a Worktree file as its body, and no workspace\(\) invokes it/,
  );

  // The Workspace's own one alone is placed in its Effector, and its secret is labelled so.
  const inside: PlacementWalk = {
    effects: placed.effects.filter((p) => p.effect.route.length),
    workspaces: placed.workspaces,
  };
  assert.equal(inside.effects.length, 1);
  const out = secretPlacementsOf(config, inside);
  assert.match(
    out.report[0]!,
    /^secret files: an Effect secret in the Effector of Workspace of workflow "w" → "ws" \(w\/report\)$/,
  );
});

/** What jr2 up walks for one registered Machine: its Effects at every route, its Workspaces. */
const placementOf = (workflow: string, machine: Parameters<typeof workspacePodsOf>[0]): PlacementWalk => ({
  effects: placedEffectsOf(machine).map((effect) => ({ workflow, effect })),
  workspaces: workspacePodsOf(machine).map((pod) => ({ workflow, pod })),
});

/** A plain Machine whose one state invokes `inner` inline. */
const invokingInline = (id: string, inner: unknown) =>
  jr2Setup({ events: [] }).createMachine({ id, initial: "a", states: { a: { invoke: { src: inner as never } } } });

test("a file-body http in an inline plain Machine is refused, though another inline Machine holds a workspace() with one of the same slot name (ADR-0068)", () => {
  // Every placement has a route of its own: an inline hop is xstate's generated invoke src, so the
  // two `report`s below the two inline Machines are two Effects, and only one is in a Workspace.
  const report = () =>
    http({ method: "PUT", url: "https://files.example.com/r", body: file("r"), auth: bearer(secret("files")) });
  const inner = jr2Setup({ events: [], actors: { report: report() } }).createMachine({
    on: { "workspace.lost": {} },
    id: "inner",
  });
  const withWs = jr2Setup({
    events: [],
    actors: { ws: workspace(inner, { repos: { app: "https://example.test/app.git" } }) },
  }).createMachine({ id: "withWs", initial: "a", states: { a: { invoke: { src: "ws" } } } });
  const bare = jr2Setup({ events: [], actors: { report: report() } }).createMachine({ id: "bare" });
  const root = jr2Setup({ events: [] }).createMachine({
    id: "w",
    type: "parallel",
    states: { one: { invoke: { src: withWs } }, two: { invoke: { src: bare } } },
  });
  const placed = placementOf("w", root);
  assert.deepEqual(
    placed.effects.map((p) => [p.effect.name, p.effect.path, p.effect.route]),
    [
      ["report", undefined, [{ inline: "xstate.invoke.0.w.one" }, "ws"]],
      ["report", undefined, [{ inline: "xstate.invoke.0.w.two" }]],
    ],
    "two routes; `path` stays undefined past an inline Machine",
  );
  const config: JR2Config = { secrets: [{ name: "files", value: VALUE }] };
  assert.throws(
    () => refuseEffectSecrets(config, placed),
    /workflow "w": the http Effect "report" sends a Worktree file as its body, and no workspace\(\) invokes it/,
  );
});

test("two Workspaces composed through inline plain Machines each get their own plan of the Workspace's Effector and secret (ADR-0059, ADR-0068)", () => {
  const upload = (name: string) =>
    http({ method: "PUT", url: "https://files.example.com/r", body: file("r"), auth: bearer(secret(name)) });
  const composing = (id: string, name: string) => {
    const inner = jr2Setup({ events: [], actors: { report: upload(name) } }).createMachine({
      on: { "workspace.lost": {} },
      id: `${id}-inner`,
    });
    const ws = workspace(inner, { repos: { app: "https://example.test/app.git" } });
    return jr2Setup({ events: [], actors: { ws } }).createMachine({
      id,
      initial: "a",
      states: { a: { invoke: { src: "ws" } } },
    });
  };
  const root = jr2Setup({ events: [] }).createMachine({
    id: "w",
    type: "parallel",
    states: { one: { invoke: { src: composing("p1", "alpha") } }, two: { invoke: { src: composing("p2", "bravo") } } },
  });
  const config: JR2Config = {
    secrets: [
      { name: "alpha", value: VALUE },
      { name: "bravo", value: VALUE },
    ],
  };
  const out = secretPlacementsOf(config, placementOf("w", root));
  // A bearer of a file-body http: the Effector of each Workspace's own Custodian holds it (ADR-0068).
  assert.deepEqual(
    out.sandbox.map((p) => [p.label, p.secrets.map((s) => s.name)]),
    [
      ['Workspace of workflow "w" → invoked inline in state "w.one" → "ws"', ["alpha"]],
      ['Workspace of workflow "w" → invoked inline in state "w.two" → "ws"', ["bravo"]],
    ],
  );
  assert.notEqual(out.sandbox[0]!.pod, out.sandbox[1]!.pod, "two pod keys");
  assert.match(
    out.report.join("\n"),
    /secret bravo: an Effect secret in the Effector of Workspace of workflow "w" → invoked inline in state "w\.two" → "ws" \(w\/report\)/,
  );
});

test("a Machine placed twice — { ws: workspace(M), plain: M } — is refused for its route outside the Workspace, in both key orders (ADR-0068)", () => {
  const report = http({
    method: "PUT",
    url: "https://files.example.com/r",
    body: file("r"),
    auth: bearer(secret("files")),
  });
  const config: JR2Config = { secrets: [{ name: "files", value: VALUE }] };
  for (const wsFirst of [true, false]) {
    const m = jr2Setup({ events: [], actors: { report } }).createMachine({ on: { "workspace.lost": {} }, id: "m" });
    const ws = workspace(m, { repos: { app: "https://example.test/app.git" } });
    const actors = wsFirst ? { ws, plain: m } : { plain: m, ws };
    const root = jr2Setup({ events: [], actors }).createMachine({ id: "w" });
    assert.throws(
      () => refuseEffectSecrets(config, placementOf("w", root)),
      /workflow "w": the http Effect "report" sends a Worktree file as its body, and no workspace\(\) invokes it/,
      wsFirst ? "ws first" : "plain first",
    );
  }
});

test("a dispatch with a target sits in the Instance Effector beside the http Effects; its bound never sets the grace (ADR-0071)", () => {
  const m = jr2Setup({
    events: [],
    actors: {
      post: http({ method: "POST", url: "https://hooks.example.com/x", auth: bearer(secret("hook")), timeout: "2m" }),
      away: dispatch("review", {
        wait: true,
        timeout: "6h",
        target: { url: "https://ops.example.com", token: secret("ops") },
      }),
      here: dispatch("review", { wait: true, timeout: "6h" }),
    },
  }).createMachine({ on: { "workspace.lost": {} }, id: "m", initial: "a", states: { a: {} } });
  const out = secretPlacementsOf(
    {
      secrets: [
        { name: "hook", value: "hook-secret-value" },
        { name: "ops", value: "ops-instance-token" },
      ],
    },
    { effects: placedEffectsOf(m).map((effect) => ({ workflow: "w", effect })), workspaces: [] },
  );
  assert.deepEqual(out.instance?.targets, [
    { scheme: "https", host: "hooks.example.com", port: 443, secrets: ["hook"] },
    { scheme: "https", host: "ops.example.com", port: 443, secrets: ["ops"] },
  ]);
  assert.deepEqual(
    out.instance?.secrets.map((s) => s.name),
    ["hook", "ops"],
  );
  assert.deepEqual(out.instance?.effects, ["w/post", "w/away"], "the in-process dispatch is in no Effector");
  assert.equal(out.instance?.longestTimeoutMs, 120_000, "a 6h wait is re-sent under its key, not waited out");
  assert.ok(
    out.report.includes("secret ops: an Effect secret in the Instance Effector (w/away)"),
    out.report.join("\n"),
  );
});

// A Hook in the Instance Effector (ADR-0068, ADR-0078): a `mac` Hook's secret is placed there as an
// Effect's is, and a kind's `posts` hosts join its fence with no secret.
test("a mac Hook places its secret in the Instance Effector, and a kind's posts join the fence with no secret", async () => {
  const { github } = await import("../../src/hook-kinds/github.ts");
  const { slack } = await import("../../src/hook-kinds/slack.ts");
  const { gitlab } = await import("../../src/hook-kinds/gitlab.ts");
  const config: JR2Config = {
    secrets: [
      { name: "GH_HOOK", value: VALUE },
      { name: "SLACK_SIGNING", value: VALUE },
      { name: "GL_HOOK", value: VALUE },
    ],
    hooks: {
      forge: github({ secret: secret("GH_HOOK") }),
      chat: slack({ secret: secret("SLACK_SIGNING") }),
      lab: gitlab({ secret: secret("GL_HOOK") }),
    },
  };
  const out = secretPlacementsOf(config, walk({}));
  assert.ok(out.instance, "the Instance Effector converges for a mac Hook alone");
  assert.deepEqual(
    out.instance.secrets.map((s) => s.name),
    ["GH_HOOK", "SLACK_SIGNING"],
    "a token Hook's secret is a digest in the Orchestrator, never in the Effector",
  );
  assert.deepEqual(out.instance.hooks, ["forge", "chat"]);
  assert.deepEqual(out.instance.effects, []);
  assert.deepEqual(out.instance.targets, [{ scheme: "https", host: "hooks.slack.com", port: 443, secrets: [] }]);
  assert.ok(out.report.includes("secret GH_HOOK: an Effect secret in the Instance Effector (hook forge)"));
  assert.ok(out.report.includes("the Instance Effector: holds GH_HOOK, SLACK_SIGNING"));
  assert.ok(out.report.includes("secret GL_HOOK: a digest in the Orchestrator (hook lab)"), out.report.join("\n"));
  assert.deepEqual(out.warnings, [], "a token Hook names its secret: never 'named by nothing'");
  assert.deepEqual(out.hookTokens, [{ name: "GL_HOOK", value: VALUE }], "only its digest reaches the Orchestrator");
});

test("a token Hook's secret from the user's Secret is a key there; one the list does not hold is refused", async () => {
  const { gitlab } = await import("../../src/hook-kinds/gitlab.ts");
  const config: JR2Config = {
    secrets: [{ name: "GL_HOOK", valueFrom: { secretKeyRef: { name: "forge", key: "token" } } }],
    hooks: { lab: gitlab({ secret: secret("GL_HOOK") }) },
  };
  const out = secretPlacementsOf(config, walk({}), { secretKeys: () => ["token"] });
  assert.deepEqual(out.hookTokens, [{ name: "GL_HOOK", secret: "forge", key: "token" }]);
  assert.equal(out.instance, undefined, "a token Hook needs no Instance Effector");
  assert.throws(
    () => refuseEffectSecrets({ hooks: config.hooks }, walk({})),
    /hooks\.lab names secret\("GL_HOOK"\), which the `secrets` list does not hold — add it/,
  );
});

test("a mac Hook that names a secret the list does not hold is refused with the line to add; a short one is refused", async () => {
  const { github } = await import("../../src/hook-kinds/github.ts");
  const missing: JR2Config = { hooks: { forge: github({ secret: secret("GH_HOOK") }) } };
  assert.throws(() => refuseEffectSecrets(missing, walk({})), /hooks\.forge names secret\("GH_HOOK"\).*add it/);
  const short: JR2Config = { ...missing, secrets: [{ name: "GH_HOOK", value: "short" }] };
  assert.throws(() => secretPlacementsOf(short, walk({})), /shorter than 8 characters/);
});

test("no Hook and no Effect: no Instance Effector", () => {
  assert.equal(secretPlacementsOf({}, walk({})).instance, undefined);
});

// An MCP server's secret (ADR-0079): the Agent claims it by naming the server, and it is held in the
// pod where that Agent's Turns run — a Workspace's, or the Instance Harness for a "none" Agent. "A
// Custodian holds what its pod's Agents name."
test("an MCP server's secret is Held in each pod whose Agents name the server, the Instance Harness too (ADR-0079)", () => {
  const config: JR2Config = {
    secrets: [
      { name: "SLACK_ACME", value: VALUE },
      { name: "SLACK_PARTNER", value: VALUE },
      { name: "UNNAMED_MCP", value: VALUE },
    ],
    mcp: {
      "slack-acme": { url: "https://slack.example/mcp", secret: "SLACK_ACME" },
      "slack-partner": { url: "https://slack.example/mcp", secret: "SLACK_PARTNER" },
      unnamed: { url: "https://other.example/mcp", secret: "UNNAMED_MCP" },
      notes: { command: "notes-mcp" },
    },
  };
  const entry = (server: string, tools?: string[] | "*") => ({
    slot: "coder",
    path: [] as string[],
    entry: { server, ...(tools ? { tools } : {}) },
  });
  const out = secretPlacementsOf(
    config,
    walk({
      workspaces: [ws({ mcp: [entry("slack-acme", "*"), entry("notes")] })],
      instanceHarness: { models: [], servers: ["slack-acme", "slack-partner"] },
    }),
  );
  assert.deepEqual(heldIn(out, ROOT), ["SLACK_ACME"]);
  assert.deepEqual(heldIn(out, "instance"), ["SLACK_ACME", "SLACK_PARTNER"]);
  assert.ok(out.claimed.has("SLACK_PARTNER") && !out.claimed.has("UNNAMED_MCP"));
  assert.ok(out.report.includes('Workspace of workflow "ticket": Custodian holds SLACK_ACME (mcp slack-acme)'));
  assert.ok(
    out.report.includes(
      "the Instance Harness: Custodian holds SLACK_ACME (mcp slack-acme), SLACK_PARTNER (mcp slack-partner)",
    ),
  );
  assert.match(out.warnings.join("\n"), /secrets\[2\] \(UNNAMED_MCP\) is named by nothing/);

  // Both Slacks in one pod: one host and one header, two Stand-ins, and the Custodian swaps by the
  // Stand-in (R5's old "one header on one host" is gone). With no `hosts`, each is bound to its
  // server's url host, in `authorization` alone.
  const { manifest } = heldSecretsOf(config, out.claimed);
  assert.deepEqual(
    manifest.secrets.map((s) => [s.name, s.hosts.map((h) => `${h.host}:${h.port}`), s.headers]),
    [
      ["SLACK_ACME", ["slack.example:443"], ["authorization"]],
      ["SLACK_PARTNER", ["slack.example:443"], ["authorization"]],
    ],
  );
});

test("the walk reads which MCP servers a Workspace's Agents and the 'none' Agents name (ADR-0079)", () => {
  const coder = agent({
    model: "anthropic/claude-x",
    instructions: "code",
    mcp: [{ server: "slack-acme", tools: ["post_message"] }],
  });
  const triage = agent({
    model: "anthropic/claude-haiku",
    instructions: "triage",
    workspace: "none",
    mcp: [{ server: "slack-partner", tools: "*" }],
  });
  const body = jr2Setup({ actors: { coder, triage } }).createMachine({
    id: "body",
    initial: "a",
    on: { "workspace.lost": ".c" },
    states: {
      a: { invoke: { src: "coder", input: { prompt: "x", cwd: "/work" } }, on: { "agent.fault": "b" } },
      b: { invoke: { src: "triage", input: { prompt: "y" } }, on: { "agent.fault": "c" } },
      c: { type: "final" },
    },
  });
  const machine = workspace(body, { repos: { app: "https://example.test/app.git" } });
  const [pod] = workspacePodsOf(machine);
  assert.deepEqual(pod?.mcp, [{ slot: "coder", path: [], entry: { server: "slack-acme", tools: ["post_message"] } }]);
  assert.deepEqual(partsOf([machine]).instanceHarness?.servers, ["slack-partner"]);
});

/** A workflow whose Workspace runs `actors` as file-body https and commands (ADR-0068). */
const effectorWorkspace = (actors: Record<string, unknown>) => {
  const inner = jr2Setup({ events: [], actors: actors as never }).createMachine({
    on: { "workspace.lost": {} },
    id: "inner",
  });
  const ws = workspace(inner, { repos: { app: "https://example.test/app.git" } });
  return placementOf("w", jr2Setup({ events: [], actors: { ws } }).createMachine({ id: "w", invoke: { src: "ws" } }));
};

test("the Workspace's Effector holds a file-body http's bearer, Basic password and header secret (ADR-0068)", () => {
  const put = (auth: unknown, headers?: Record<string, unknown>) =>
    http({ method: "PUT", url: "https://files.example.com/r", body: file("r"), auth, headers } as never);
  const placed = effectorWorkspace({
    one: put(bearer(secret("files"))),
    two: http({
      method: "PUT",
      url: "http://legacy.example.com/r",
      body: file("r"),
      auth: basic("deploy", secret("legacy")),
    }),
    three: put(undefined, { "x-api-key": text`${secret("key-one")}`, "x-token": text`Bearer ${secret("key-two")}` }),
  });
  const config: JR2Config = {
    secrets: [
      { name: "files", value: VALUE },
      { name: "legacy", valueFrom: { secretKeyRef: { name: "team", key: "legacy" } } },
      { name: "key-one", value: VALUE },
      { name: "key-two", value: VALUE },
    ],
  };
  const out = secretPlacementsOf(config, placed, { secretKeys: () => ["legacy"], valueLength: () => 20 });
  const plan = out.sandbox[0]!;
  assert.deepEqual(plan.secrets, [
    { name: "files", source: { kind: "literal" } },
    { name: "legacy", source: { kind: "secret", secret: "team", key: "legacy" } },
    { name: "key-one", source: { kind: "literal" } },
    { name: "key-two", source: { kind: "literal" } },
  ]);
  assert.deepEqual(plan.values, { files: VALUE, "key-one": VALUE, "key-two": VALUE });
  assert.match(out.report.join("\n"), /the Workspace's Effector holds files, legacy, key-one, key-two$/m);
});

// The Effector calls the target itself and builds each header from the value (ADR-0068). So a header
// in any form, a plain-HTTP target on any port, and one secret in a header, a url's path and a
// credentialed command's env are each accepted.
test("the Workspace's Effector holds a header secret in any form, toward any port, and also as a command's or a url's value (ADR-0068)", () => {
  const config: JR2Config = {
    secrets: [
      { name: "user", value: VALUE },
      { name: "pass", value: VALUE },
      { name: "aws", value: VALUE },
    ],
  };
  const put = (def: Record<string, unknown>) =>
    http({ method: "PUT", url: "https://files.example.com/r", body: file("r"), ...def } as never);
  const deploy = {
    name: "deploy",
    path: [],
    route: [],
    kind: "command",
    placement: "sandbox",
    argv: ["deploy"],
    timeoutMs: 1000,
    secrets: ["aws"],
  } as CarriedEffect;
  const placed = effectorWorkspace({
    one: put({ auth: basic(secret("user"), secret("pass")) }),
    two: put({ headers: { "x-k": text`Negotiate ${secret("aws")}` } }),
    three: put({ url: "http://legacy.example.com:8080/r", auth: bearer(secret("aws")) }),
    four: put({ url: text`https://files.example.com/u/${secret("aws")}/r`, auth: bearer(secret("aws")) }),
  });
  placed.workspaces[0]!.pod.effects.push(deploy);
  refuseEffectSecrets(config, placed);
  const plan = secretPlacementsOf(config, placed).sandbox[0]!;
  assert.deepEqual(
    plan.secrets.map((s) => s.name),
    ["user", "pass", "aws"],
  );
});

test("each call of a Query is placed in the Instance Effector as the same Effect in a state is, also in a Workspace (ADR-0068, ADR-0090)", () => {
  const ci = query(async () => 1, {
    output: z.number(),
    uses: {
      runs: http({
        method: "GET",
        url: "https://api.example.com/runs",
        auth: bearer(secret("gh")),
        idempotent: true,
        timeout: "45s",
      }),
      find: mcp.call("tickets", "find", { reads: true }),
    },
  });
  const body = jr2Setup({ actors: { ci } }).createMachine({ id: "m", on: { "workspace.lost": {} } } as never);
  const machine = workspace(body as never, {}) as unknown as AnyStateMachine;
  const out = secretPlacementsOf(
    {
      secrets: [
        { name: "gh", value: VALUE },
        { name: "tickets-token", value: VALUE },
      ],
      mcp: { tickets: { url: "https://mcp.example.com/tickets", secret: "tickets-token", timeout: "10s" } },
    },
    placementWalkOf([{ name: "w", machine }]),
  );
  assert.deepEqual(
    out.instance?.secrets.map((s) => s.name),
    ["gh", "tickets-token"],
  );
  assert.deepEqual(out.instance?.targets, [
    { scheme: "https", host: "api.example.com", port: 443, secrets: ["gh"] },
    { scheme: "https", host: "mcp.example.com", port: 443, secrets: ["tickets-token"] },
  ]);
  assert.deepEqual(Object.keys(out.instance!.mcp), ["tickets"]);
  assert.equal(out.instance?.longestTimeoutMs, 45_000);
  assert.deepEqual(out.instance?.effects, ["w/ci.runs", "w/ci.find"]);
  assert.ok(out.report.includes("secret gh: an Effect secret in the Instance Effector (w/ci.runs)"));
  assert.deepEqual(out.sandbox, []);
  assert.deepEqual(out.warnings, []);
});
