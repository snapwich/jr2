// The models of a guest harness's Turn (ADR-0086): `main` is the Turn's model, and each alias
// resolves by `extraModels`. The real catalog proves the facts a user meets (`"cheaper"` on Sonnet
// gives Haiku); small fake catalogs prove the edges (no price, a tie, a refusal).

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  admittedModelIds,
  guestCatalogOf,
  guestModelsFor,
  type GuestCatalog,
  type GuestModels,
} from "../../src/claude-code/guest-models.ts";
import { modelsFor, resolveModel } from "../../src/provider/provider.ts";

const registry = modelsFor({}, {});
const real = guestCatalogOf(registry);
const sonnet = resolveModel(registry, "anthropic/claude-sonnet-5-5");

/** The id of each model, by name. */
function ids(models: GuestModels | { refusal: string }): Record<string, string> {
  assert.ok(!("refusal" in models), "refusal" in models ? models.refusal : "");
  const m = models as GuestModels;
  return { main: m.main.id, haiku: m.haiku.id, sonnet: m.sonnet.id, opus: m.opus.id, fable: m.fable.id };
}

function refusal(models: GuestModels | { refusal: string }): string {
  assert.ok("refusal" in models, "expected a refusal");
  return models.refusal;
}

/** A model of a fake catalog: only the fields the resolution reads are real. */
function fake(provider: string, id: string, input: number, output: number, api = "anthropic-messages"): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl: "https://example.test",
    reasoning: true,
    input: ["text"],
    cost: { input, output, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
  } as Model<Api>;
}

function catalogOf(...models: Model<Api>[]): GuestCatalog {
  return {
    resolve(ref) {
      const model = models.find((m) => `${m.provider}/${m.id}` === ref);
      if (!model) throw new Error(`model "${ref}" is not in the catalog`);
      return model;
    },
    modelsOf: (provider) => models.filter((m) => m.provider === provider),
  };
}

test('"cheaper" on Claude Sonnet 5.5 gives haiku = Claude Haiku 5.5; the other aliases are the Turn\'s model', () => {
  const models = guestModelsFor(sonnet, "cheaper", real);
  assert.deepEqual(ids(models), {
    main: "claude-sonnet-5-5",
    haiku: "claude-haiku-5-5",
    sonnet: "claude-sonnet-5-5",
    opus: "claude-sonnet-5-5",
    fable: "claude-sonnet-5-5",
  });
  assert.deepEqual(admittedModelIds(models as GuestModels), ["claude-sonnet-5-5", "claude-haiku-5-5"]);
});

test('"cheaper" on the cheapest model gives that model: it is a candidate itself', () => {
  const haiku = resolveModel(registry, "anthropic/claude-haiku-5-5");
  const models = guestModelsFor(haiku, "cheaper", real);
  assert.equal(ids(models).haiku, "claude-haiku-5-5");
  assert.deepEqual(admittedModelIds(models as GuestModels), ["claude-haiku-5-5"]);
});

test('"cheaper" takes no model that costs more on input or on output, even with a lower output cost', () => {
  const turn = fake("p", "turn", 2, 10);
  const lopsided = fake("p", "lopsided", 3, 1); // cheaper output, dearer input: not a candidate
  const fair = fake("p", "fair", 1, 5);
  assert.equal(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, lopsided, fair))).haiku, "fair");
});

test('"cheaper" chooses the lowest output cost first: input cost only breaks a tie', () => {
  const turn = fake("p", "turn", 2, 10);
  const x = fake("p", "x", 1.5, 4); // lower output, higher input: wins
  const y = fake("p", "y", 0.5, 5); // lower input, higher output: an input-first order would choose it
  assert.equal(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, y, x))).haiku, "x");
  assert.equal(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, x, y))).haiku, "x");
});

test('"cheaper" breaks a tie on output cost by input cost, then by the id', () => {
  const turn = fake("p", "turn", 2, 10);
  const a = fake("p", "b-model", 1, 5);
  const b = fake("p", "a-model", 1, 5);
  const c = fake("p", "c-model", 0.5, 5);
  assert.equal(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, a, b))).haiku, "a-model");
  assert.equal(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, a, b, c))).haiku, "c-model");
});

test('"cheaper" keeps the Turn\'s model when another model has the same price', () => {
  const turn = fake("p", "z-turn", 2, 10);
  const same = fake("p", "a-same", 2, 10);
  assert.equal(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, same))).haiku, "z-turn");
});

test('"cheaper" reads a cost of 0 as no price: an unpriced provider is "none", and an unpriced model is never chosen', () => {
  const turn = fake("vllm", "big", 0, 0);
  const small = fake("vllm", "small", 0, 0);
  assert.deepEqual(
    new Set(Object.values(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, small))))),
    new Set(["big"]),
  );
  const half = fake("p", "half", 1, 0); // an input price alone is no price
  const priced = fake("p", "priced", 2, 10);
  assert.equal(
    ids(guestModelsFor(priced, "cheaper", catalogOf(priced, half, fake("p", "free", 0, 0)))).haiku,
    "priced",
  );
  assert.equal(ids(guestModelsFor(half, "cheaper", catalogOf(half, priced))).haiku, "half");
});

test('"cheaper" looks only at the provider of the Turn\'s model, and only at Anthropic Messages models', () => {
  const turn = fake("p", "turn", 2, 10);
  assert.equal(ids(guestModelsFor(turn, "cheaper", catalogOf(turn, fake("q", "other", 0.1, 0.5)))).haiku, "turn");
  assert.equal(
    ids(guestModelsFor(turn, "cheaper", catalogOf(turn, fake("p", "chat", 0.1, 0.5, "openai-completions")))).haiku,
    "turn",
  );
});

test('"none": each alias is the Turn\'s model, and the Turn admits that id alone', () => {
  const models = guestModelsFor(sonnet, "none", real);
  assert.deepEqual(new Set(Object.values(ids(models))), new Set(["claude-sonnet-5-5"]));
  assert.deepEqual(admittedModelIds(models as GuestModels), ["claude-sonnet-5-5"]);
});

test("a record: each alias that it names is that model, each other alias the Turn's model", () => {
  const models = guestModelsFor(
    sonnet,
    { haiku: "anthropic/claude-haiku-5-5", opus: "anthropic/claude-opus-5-5" },
    real,
  );
  assert.deepEqual(ids(models), {
    main: "claude-sonnet-5-5",
    haiku: "claude-haiku-5-5",
    sonnet: "claude-sonnet-5-5",
    opus: "claude-opus-5-5",
    fable: "claude-sonnet-5-5",
  });
  assert.deepEqual(admittedModelIds(models as GuestModels), [
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-5-5",
  ]);
  // An empty record names no alias: each is the Turn's model.
  assert.deepEqual(new Set(Object.values(ids(guestModelsFor(sonnet, {}, real)))), new Set(["claude-sonnet-5-5"]));
});

test("a record's model that does not resolve is refused, with the alias, the ref and the reason", () => {
  assert.match(
    refusal(guestModelsFor(sonnet, { haiku: "anthropic/claude-ghost" }, real)),
    /^extraModels\.haiku "anthropic\/claude-ghost" names no model: .*claude-ghost/,
  );
});

test("a record's model on another provider is refused, with both providers", () => {
  const turn = fake("p", "turn", 2, 10);
  const text = refusal(guestModelsFor(turn, { sonnet: "q/other" }, catalogOf(turn, fake("q", "other", 1, 5))));
  assert.match(text, /^extraModels\.sonnet "q\/other" is on the provider "q".*"p\/turn" is on "p"/);
});

test("a record's model that does not speak Anthropic Messages is refused", () => {
  const turn = fake("p", "turn", 2, 10);
  const chat = fake("p", "chat", 1, 5, "openai-completions");
  assert.match(
    refusal(guestModelsFor(turn, { fable: "p/chat" }, catalogOf(turn, chat))),
    /^extraModels\.fable "p\/chat" speaks openai-completions/,
  );
});

test("a Turn's model that does not speak Anthropic Messages is refused, whatever extraModels says", () => {
  const turn = fake("vllm", "qwen", 0, 0, "openai-completions");
  for (const extra of ["cheaper", "none", {}] as const) {
    assert.match(
      refusal(guestModelsFor(turn, extra, catalogOf(turn))),
      /"vllm\/qwen" speaks openai-completions, and a guest harness needs/,
    );
  }
});
