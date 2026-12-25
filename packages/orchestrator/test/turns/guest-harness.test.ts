// The checks of a guest harness before a Turn (ADR-0086): the walk's refusals, which `jr2 check`,
// `jr2 up` and the door share, and the one normal form that the admission carries.

import { test } from "node:test";
import assert from "node:assert/strict";
import { assemblyRefusals, guestHarnessRefusals, type LoadedWorkflow } from "../../src/assembly/assembly-checks.ts";
import {
  guestHarnessShapeFault,
  guestHarnessSpecOf,
  namedExtraModels,
  onGuestApi,
} from "../../src/turns/guest-harness.ts";
import type { AgentDefinition } from "../../src/turns/agent.ts";
import type { JR2Config } from "../../src/config/config.ts";
import { customize } from "../../src/authoring/customize.ts";
import { agent } from "../../src/turns/harness-client.ts";
import { partsOf } from "../../src/authoring/parts.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { workspace } from "../../src/authoring/workspace.ts";

const CUSTOM: JR2Config = {
  harness: { provider: { id: "vllm", api: "openai-completions", baseUrl: "https://vllm.example.test/v1" } },
};

/** A Workflow whose `coder` runs in a Workspace and whose `triage` is a "none" Agent. */
function guestWorkflow(coder: Partial<AgentDefinition>, triage: Partial<AgentDefinition> = {}): LoadedWorkflow {
  const body = jr2Setup({
    events: [],
    actors: {
      coder: agent({ model: "anthropic/claude-sonnet-5-5", instructions: "i", ...coder }),
      triage: agent({ model: "anthropic/claude-sonnet-5-5", instructions: "i", workspace: "none", ...triage }),
    },
  }).createMachine({
    on: { "workspace.lost": {}, "agent.fault": {} },
    id: "body",
    initial: "working",
    states: {
      working: { invoke: { id: "coder", src: "coder", input: { prompt: "go", cwd: "/work" } } },
      other: { invoke: { id: "triage", src: "triage", input: { prompt: "go" } } },
    },
  });
  const ws = workspace(body, { repos: { app: "https://example.test/app.git" } });
  const machine = jr2Setup({ events: [], actors: { ws } }).createMachine({
    id: "top",
    initial: "a",
    states: { a: { invoke: { src: "ws" } } },
  });
  return { name: "ticket", machine };
}

test('the normal form: the string and an omitted extraModels are extraModels "cheaper" (ADR-0086)', () => {
  assert.equal(guestHarnessSpecOf(undefined), undefined);
  assert.deepEqual(guestHarnessSpecOf("claude-code"), { name: "claude-code", extraModels: "cheaper" });
  assert.deepEqual(guestHarnessSpecOf({ name: "claude-code" }), { name: "claude-code", extraModels: "cheaper" });
  assert.deepEqual(guestHarnessSpecOf({ name: "claude-code", extraModels: "none" }), {
    name: "claude-code",
    extraModels: "none",
  });
  assert.deepEqual(namedExtraModels({ opus: "a/o", haiku: "a/h" }), [
    { alias: "haiku", model: "a/h" },
    { alias: "opus", model: "a/o" },
  ]);
  assert.deepEqual(namedExtraModels("cheaper"), []);
});

test("the walk carries each Agent with a guest harness, with its route, its model and its Workspace (ADR-0086)", () => {
  const w = guestWorkflow({ guestHarness: "claude-code" });
  assert.deepEqual(partsOf([w.machine]).guestAgents, [
    {
      slot: "coder",
      path: ["ws"],
      workspace: "write",
      model: "anthropic/claude-sonnet-5-5",
      guestHarness: "claude-code",
    },
  ]);
  assert.deepEqual(partsOf([guestWorkflow({}).machine]).guestAgents, []);
});

test('a guest harness on a "none" Agent is refused, with the customize() line that clears it (ADR-0086, ADR-0031)', () => {
  const lines = guestHarnessRefusals([guestWorkflow({}, { guestHarness: "claude-code" })], undefined);
  assert.deepEqual(lines, [
    'workflow "ticket": Agent "triage" (on the Machine composed as "ws") has workspace: "none" and a guest harness — ' +
      'a "none" Agent\'s Turns run on the Instance Harness, which has no Sandbox, and a guest harness runs in the ' +
      "Agent's Sandbox: drop it where the Machine is registered: export const machine = customize(<import>, { actors: " +
      "{ ws: { agents: { triage: { guestHarness: undefined } } } } }), or give the Agent a Workspace (ADR-0086, ADR-0031)",
  ]);
});

test("a guest harness on a model of the custom provider is refused: its API is not Anthropic Messages (ADR-0086)", () => {
  const lines = guestHarnessRefusals([guestWorkflow({ model: "vllm/qwen", guestHarness: "claude-code" })], CUSTOM);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(
    lines[0]!,
    /^workflow "ticket": Agent "coder" \(on the Machine composed as "ws"\) has a guest harness, and its model "vllm\/qwen" is on the custom provider "vllm" \(harness\.provider\), whose API is openai-completions — a guest harness needs a model on a provider whose API is Anthropic Messages \(anthropic-messages\)/,
  );
});

test("a model of extraModels on another provider than the Agent's model is refused (ADR-0086)", () => {
  const lines = guestHarnessRefusals(
    [
      guestWorkflow({
        guestHarness: {
          name: "claude-code",
          extraModels: { haiku: "anthropic/claude-haiku-5-5", opus: "bedrock/claude-opus-5-5" },
        },
      }),
    ],
    undefined,
  );
  assert.deepEqual(lines, [
    'workflow "ticket": Agent "coder" (on the Machine composed as "ws"): guestHarness.extraModels.opus ' +
      '"bedrock/claude-opus-5-5" is on the provider "bedrock", and the Agent\'s model "anthropic/claude-sonnet-5-5" ' +
      'is on "anthropic": each model of a guest harness is on the provider of the Agent\'s model (ADR-0086)',
  ]);
});

test("a guest harness of a shape the type does not allow is refused (ADR-0086)", () => {
  const cast = (v: unknown) => v as AgentDefinition["guestHarness"];
  for (const [value, said] of [
    [cast("codex"), /has guestHarness "codex"/],
    [cast({ name: "codex" }), /named "codex"/],
    [cast({ name: "claude-code", extraModels: "all" }), /extraModels "all"/],
    [cast({ name: "claude-code", extraModels: { small: "anthropic/x" } }), /the alias "small"/],
    [cast({ name: "claude-code", extraModels: { haiku: "claude-haiku-5-5" } }), /is not "<provider>\/<modelId>"/],
    [cast({ name: "claude-code", effort: "high" }), /the key "effort"/],
  ] as const) {
    const lines = guestHarnessRefusals([guestWorkflow({ guestHarness: value })], undefined);
    assert.equal(lines.length, 1, JSON.stringify(value));
    assert.match(lines[0]!, said);
  }
  assert.equal(guestHarnessShapeFault("claude-code"), undefined);
  assert.equal(guestHarnessShapeFault({ name: "claude-code", extraModels: { fable: "a/b" } }), undefined);
});

test("a guest harness that the walk can run is not refused (ADR-0086)", () => {
  for (const guestHarness of [
    "claude-code",
    { name: "claude-code", extraModels: "none" },
    { name: "claude-code", extraModels: { haiku: "anthropic/claude-haiku-5-5" } },
  ] as const) {
    assert.deepEqual(guestHarnessRefusals([guestWorkflow({ guestHarness })], CUSTOM), []);
  }
});

test("a guest harness on a catalog model that is not on Anthropic Messages is refused before the cluster (ADR-0086)", () => {
  assert.deepEqual(
    guestHarnessRefusals([guestWorkflow({ model: "openai/gpt-5", guestHarness: "claude-code" })], CUSTOM),
    [
      'workflow "ticket": Agent "coder" (on the Machine composed as "ws") has a guest harness, and its model ' +
        '"openai/gpt-5" is not a model of pi\'s catalog whose API is Anthropic Messages — a guest harness needs a ' +
        "model on a provider whose API is Anthropic Messages (anthropic-messages): give the Agent such a model, or no " +
        "guest harness (ADR-0086)",
    ],
  );
  // A model that the catalog does not hold is refused in the same words: the Harness could not run it.
  assert.equal(
    guestHarnessRefusals([guestWorkflow({ model: "anthropic/no-such-model", guestHarness: "claude-code" })], undefined)
      .length,
    1,
  );
  // A model of a record on the Agent's provider, but on another API, is refused too.
  assert.deepEqual(
    guestHarnessRefusals(
      [
        guestWorkflow({
          model: "openrouter/anthropic/claude-sonnet-4.5",
          guestHarness: { name: "claude-code", extraModels: { haiku: "openrouter/openai/gpt-5" } },
        }),
      ],
      undefined,
    ),
    [
      'workflow "ticket": Agent "coder" (on the Machine composed as "ws"): guestHarness.extraModels.haiku ' +
        '"openrouter/openai/gpt-5" is not a model of pi\'s catalog whose API is Anthropic Messages — a guest harness ' +
        "needs a model on a provider whose API is Anthropic Messages (anthropic-messages) (ADR-0086)",
    ],
  );
});

test("onGuestApi reads the provider at the first slash, and no key of Object's prototype is a provider", () => {
  assert.equal(onGuestApi("anthropic/claude-sonnet-5-5"), true);
  assert.equal(onGuestApi("openai/gpt-5"), false);
  assert.equal(onGuestApi("claude-sonnet-5-5"), false);
  assert.equal(onGuestApi("constructor/x"), false);
  assert.equal(onGuestApi("__proto__/x"), false);
});

test("customize() sets and clears a guest harness, and the walk reads the result (ADR-0086)", () => {
  const { machine } = guestWorkflow({}, { guestHarness: "claude-code" });
  const cleared = customize(machine, { actors: { ws: { agents: { triage: { guestHarness: undefined } } } } });
  assert.deepEqual(guestHarnessRefusals([{ name: "ticket", machine: cleared }], undefined), []);
  const set = customize(machine, {
    actors: { ws: { agents: { triage: { guestHarness: undefined }, coder: { guestHarness: "claude-code" } } } },
  });
  assert.deepEqual(
    partsOf([set]).guestAgents.map((a) => a.slot),
    ["coder"],
  );
});

test("the door refuses the same guest harness lines as jr2 up (ADR-0069, ADR-0086)", async () => {
  const workflows = [guestWorkflow({}, { guestHarness: "claude-code" })];
  const lines = await assemblyRefusals({ config: {}, workflows });
  assert.deepEqual(lines, guestHarnessRefusals(workflows, {}));
});
