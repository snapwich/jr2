// The models of pi's catalog that a guest harness can use (ADR-0086), checked against pi at the
// exact pin. `@jr2/orchestrator` holds them as plain data — it has no pi dependency, and `jr2 check`,
// `jr2 up` and the door read the table host-side — and `scripts/guest-catalog.ts` writes it
// (`just guest-catalog`). So a pi bump that adds a model, or moves one to another API, fails the
// default gate here until the recipe runs, and the walk and the Harness cannot disagree on a model.

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { GUEST_CATALOG, GUEST_MODEL_ALIASES as WALK_ALIASES, onGuestApi } from "@jr2/orchestrator/internal";
import { GUEST_CATALOG_FILE, guestCatalog, guestCatalogSource } from "../../scripts/guest-catalog.ts";
import { guestCatalogOf, guestModelsFor } from "../../src/claude-code/guest-models.ts";
import { modelsFor } from "../../src/provider/provider.ts";
import { GUEST_MODEL_ALIASES } from "@jr2/agent-protocol/wire";

const models = modelsFor(undefined, {});
const catalog = guestCatalogOf(models);
const every = builtinModels().getModels();

test("the walk's view of each catalog model is the Harness's: a guest harness on it is refused by both or by neither", () => {
  assert.ok(every.length > 0);
  for (const model of every) {
    const ref = `${model.provider}/${model.id}`;
    const harness = guestModelsFor(models.getModel(model.provider, model.id)!, "none", catalog);
    assert.equal(onGuestApi(ref), !("refusal" in harness), `${ref}: the walk and guestModelsFor disagree`);
  }
});

test('"cheaper" gives only a model that the walk admits, so it can make no refusal that the walk does not see', () => {
  for (const model of every) {
    const ref = `${model.provider}/${model.id}`;
    if (!onGuestApi(ref)) continue;
    const result = guestModelsFor(models.getModel(model.provider, model.id)!, "cheaper", catalog);
    assert.ok(!("refusal" in result), `${ref}: "cheaper" refused: ${"refusal" in result ? result.refusal : ""}`);
    for (const m of Object.values(result)) {
      assert.ok(onGuestApi(`${m.provider}/${m.id}`), `${ref}: "cheaper" gives ${m.provider}/${m.id}`);
      assert.equal(m.provider, model.provider);
    }
  }
});

test("the table is pi's: each model on Anthropic Messages, and no other", () => {
  assert.deepEqual(GUEST_CATALOG, guestCatalog());
});

test("the checked-in file is the script's exact text: a hand edit of any byte, the header's pi pin included, or a bump without `just guest-catalog`, fails here", async () => {
  assert.equal(
    readFileSync(GUEST_CATALOG_FILE, "utf8"),
    await guestCatalogSource(guestCatalog(), GUEST_CATALOG_FILE),
    "run `just guest-catalog` and check in packages/orchestrator/src/turns/guest-catalog.generated.ts",
  );
});

test("the walk and the Harness know the same aliases of a guest harness's models", () => {
  assert.deepEqual([...WALK_ALIASES], [...GUEST_MODEL_ALIASES]);
});
