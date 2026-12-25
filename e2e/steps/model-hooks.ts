// The @model tier's per-scenario setup. The rest of the lifecycle is the e2e suite's (`steps/hooks.ts`):
// the step timeout and the teardown.

import { Before } from "@cucumber/cucumber";
import { guestHarnessOf, scenarioRefusal } from "../lib/model-guest.ts";
import type { ModelWorld } from "./model-world.ts";

// The model tier (@model, ADR-0066) is the kind tier's shape — one shared instance, a namespace
// per scenario — with a real endpoint profile materialized into it first. On the guest harness axis
// (ADR-0086), a scenario that is not tagged for the guest harness fails here, before it converges:
// its cell would be of jr2's own engine, under the guest harness's key (`lib/model-guest.ts`).
Before({ tags: "@model" }, async function (this: ModelWorld, { pickle }): Promise<void> {
  const refused = scenarioRefusal(
    pickle.tags.map((t) => t.name),
    guestHarnessOf(process.env),
  );
  if (refused !== undefined) throw new Error(refused);
  await this.setupModel();
});
