// A guest harness at the Harness's two checks (ADR-0086, ADR-0019): the admission refuses a Turn
// whose models the guest harness cannot use, and the provider preflight's check resolves each guest
// harness's models with the same catalog, then checks each model that `jr2 up` did not name.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { guestAdmissionFault } from "../../src/claude-code/guest-admission.ts";
import { guestPreflightLine, PREFLIGHT_GUEST_ARG } from "../../src/provider/preflight-line.ts";
import { modelsFor } from "../../src/provider/provider.ts";
import { resolveDefinition } from "../../src/wire/spec.ts";
import { type AgentDefinition, type GuestHarnessSpec } from "@jr2/agent-protocol/wire";
import { startAnthropicGateway } from "../support/anthropic-gateway.ts";

const models = modelsFor(
  { provider: { id: "vllm", api: "openai-completions", baseUrl: "http://llm.lan:8000/v1" } },
  {},
);
/** A model of pi's catalog whose API is not Anthropic Messages. */
const OPENAI = `openai/${models.getModels("openai").find((m) => m.api !== "anthropic-messages")!.id}`;
const guest = (extraModels: GuestHarnessSpec["extraModels"] = "cheaper"): GuestHarnessSpec => ({
  name: "claude-code",
  extraModels,
});
const definition = (over: Partial<AgentDefinition> = {}): AgentDefinition => ({
  model: "anthropic/claude-sonnet-5-5",
  instructions: "i",
  guestHarness: guest(),
  ...over,
});

test("admission: an Agent with no guest harness, or one whose models the guest harness can use, admits", () => {
  assert.equal(
    guestAdmissionFault(models, resolveDefinition(definition({ guestHarness: undefined })), true),
    undefined,
  );
  assert.equal(guestAdmissionFault(models, resolveDefinition(definition()), true), undefined);
  assert.equal(
    guestAdmissionFault(
      models,
      resolveDefinition(definition({ guestHarness: guest({ haiku: "anthropic/claude-haiku-5-5" }) })),
      true,
    ),
    undefined,
  );
  // A model that resolves to nothing is `admissionFault`'s to name, not this check's.
  assert.equal(guestAdmissionFault(models, resolveDefinition(definition({ model: "ghost/x" })), true), undefined);
});

test("admission: a Dial model that is not on Anthropic Messages is refused, with guestModelsFor's text (ADR-0086)", () => {
  for (const dial of [OPENAI, "vllm/qwen"]) {
    const fault = guestAdmissionFault(models, resolveDefinition(definition(), { model: dial }), true);
    assert.match(
      fault ?? "",
      new RegExp(
        `^the Turn's model "${dial.replace(/[/.]/g, "\\$&")}" cannot run the Agent's guest harness \\(claude-code\\): `,
      ),
    );
    assert.match(fault ?? "", /a guest harness needs a model on a provider whose API is Anthropic Messages/);
  }
});

test("admission: a model of extraModels on another provider than the Dial model is refused (ADR-0086)", () => {
  const fault = guestAdmissionFault(
    models,
    resolveDefinition(definition({ guestHarness: guest({ opus: "anthropic/claude-opus-5-5" }) }), {
      model: "vllm/qwen",
    }),
    true,
  );
  assert.match(fault ?? "", /speaks openai-completions/);
  const other = guestAdmissionFault(
    models,
    resolveDefinition(definition({ guestHarness: guest({ opus: OPENAI }) })),
    true,
  );
  assert.match(other ?? "", /each model of a guest harness is on the provider of the Turn's model/);
});

test('admission: a guest harness on a "none" Agent, or on the Instance Harness, is refused (ADR-0086, ADR-0031)', () => {
  const fault = guestAdmissionFault(models, resolveDefinition(definition({ workspace: "none" })), true);
  assert.match(fault ?? "", /a guest harness runs in the Agent's Sandbox, and a "none" Agent has none/);
  const instance = guestAdmissionFault(models, resolveDefinition(definition()), false);
  assert.match(instance ?? "", /the Instance Harness has no Sandbox/);
  assert.equal(
    guestAdmissionFault(models, resolveDefinition(definition({ guestHarness: undefined })), false),
    undefined,
  );
});

test("provider-preflight.ts: each guest harness's models, from the catalog, and the check of each model the argv did not name", async () => {
  const gateway = await startAnthropicGateway("tool");
  try {
    const script = fileURLToPath(new URL("../../src/server/provider-preflight.ts", import.meta.url));
    const env = {
      ...process.env,
      ANTHROPIC_API_KEY: "x",
      // The check pod's `proxy` loopback, as in a Custodian: here the fake gateway answers there.
      JR2_HARNESS_JSON: "{}",
      JR2_PROXY_LOOPBACK: gateway.url,
    };
    const cheaper = JSON.stringify({ model: "anthropic/claude-sonnet-5-5", extraModels: "cheaper" });
    const wrong = JSON.stringify({ model: OPENAI, extraModels: "none" });
    const failed = await promisify(execFile)(
      process.execPath,
      [script, "anthropic/claude-sonnet-5-5", PREFLIGHT_GUEST_ARG, cheaper, wrong],
      { env },
    ).catch((err: { code?: number; stdout?: string }) => err);
    // The refused guest harness fails the check.
    assert.equal((failed as { code?: number }).code, 1);
    const lines = ((failed as { stdout?: string }).stdout ?? "").trim().split("\n");
    assert.equal(
      lines[0],
      guestPreflightLine(1, {
        kind: "models",
        models: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"],
      }),
    );
    assert.ok(lines[1]!.startsWith("jr2.preflight guest=2 result=fault reason="), lines[1]!);
    assert.match(lines[1]!, /a guest harness needs a model on a provider whose API is Anthropic Messages/);
    // Each model once: the argv's model, then the model that "cheaper" gave.
    assert.deepEqual(
      lines.slice(2).filter((l) => l.endsWith(" result=start")),
      [
        "jr2.preflight model=anthropic/claude-sonnet-5-5 result=start",
        "jr2.preflight model=anthropic/claude-haiku-5-5 result=start",
      ],
    );
  } finally {
    await gateway.close();
  }
});
