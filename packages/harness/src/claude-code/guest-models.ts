// The models of a guest harness's Turn (ADR-0086): the Turn's model and what each alias resolves
// to. Claude Code asks for models by alias (`haiku` for background tasks and its Explore and
// web-fetch subagents, any alias for a subagent that names one), so the Harness sets each alias
// to a model, and `proxy` admits only those ids for the Turn.
//
// Pure: a model in, a catalog view in, the models out. Two callers read it: the CLI's preflight
// (`jr2 up` checks each model that `"cheaper"` or a record gives) and the Claude Code Turn (it sets
// `--model` and `ANTHROPIC_DEFAULT_<ALIAS>_MODEL` from it, and gives `admittedModelIds` to `proxy`).

import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { resolveModel } from "../provider/provider.ts";
import { GUEST_MODEL_ALIASES, type ExtraModelsSpec } from "@jr2/agent-protocol/wire";

/** The wire API that a guest harness speaks: Claude Code sends Anthropic Messages requests. */
const ANTHROPIC_MESSAGES = "anthropic-messages";

/** The model of a guest harness's Turn (`main`) and the model of each alias. */
export type GuestModels = {
  main: Model<Api>;
  haiku: Model<Api>;
  sonnet: Model<Api>;
  opus: Model<Api>;
  fable: Model<Api>;
};

/** The part of the Harness's models that the resolution reads: one `<provider>/<modelId>`, and the
 * models of one provider. `resolve` throws on a ref that names no model, as `resolveModel` does. */
export type GuestCatalog = {
  resolve(ref: string): Model<Api>;
  modelsOf(provider: string): readonly Model<Api>[];
};

/** The {@link GuestCatalog} of a registry from `modelsFor`. */
export function guestCatalogOf(models: Models): GuestCatalog {
  return { resolve: (ref) => resolveModel(models, ref), modelsOf: (provider) => models.getModels(provider) };
}

/**
 * The models of a guest harness's Turn on `turnModel`, or the refusal (ADR-0086):
 * - `"none"`: each alias is the Turn's model.
 * - `"cheaper"`: `haiku` is the model of the Turn model's provider whose input and output costs are
 *   each at most the Turn model's, with the lowest output cost (then the lowest input cost, then the
 *   id). A cost of 0 is no price: such a model is never chosen, and a Turn model with one makes
 *   `"cheaper"` the same as `"none"`. The other aliases are the Turn's model.
 * - A record: each alias that it names is that model, and each other alias is the Turn's model.
 *
 * Refused: a Turn model, or a model of a record, that does not speak Anthropic Messages; a model of
 * a record that does not resolve, or that is on another provider than the Turn's model.
 */
export function guestModelsFor(
  turnModel: Model<Api>,
  extraModels: ExtraModelsSpec,
  catalog: GuestCatalog,
): GuestModels | { refusal: string } {
  if (turnModel.api !== ANTHROPIC_MESSAGES) {
    return {
      refusal:
        `the model "${refOf(turnModel)}" speaks ${turnModel.api}, and a guest harness needs a model on a provider ` +
        `whose API is Anthropic Messages (${ANTHROPIC_MESSAGES}) (ADR-0086)`,
    };
  }
  const all = (model: Model<Api>): GuestModels => ({
    main: turnModel,
    haiku: model,
    sonnet: turnModel,
    opus: turnModel,
    fable: turnModel,
  });
  if (extraModels === "none") return all(turnModel);
  if (extraModels === "cheaper") {
    const best = cheapest(turnModel, catalog.modelsOf(turnModel.provider));
    // Resolve the choice as a record's model resolves, so that each model has the same baseUrl.
    return all(best === turnModel ? turnModel : catalog.resolve(refOf(best)));
  }

  const models = all(turnModel);
  for (const alias of GUEST_MODEL_ALIASES) {
    const ref = extraModels[alias];
    if (ref === undefined) continue;
    const named = `extraModels.${alias} "${ref}"`;
    let model: Model<Api>;
    try {
      model = catalog.resolve(ref);
    } catch (err) {
      return { refusal: `${named} names no model: ${err instanceof Error ? err.message : String(err)} (ADR-0086)` };
    }
    if (model.provider !== turnModel.provider) {
      return {
        refusal:
          `${named} is on the provider "${model.provider}", and the Turn's model "${refOf(turnModel)}" is on ` +
          `"${turnModel.provider}": each model of a guest harness is on the provider of the Turn's model (ADR-0086)`,
      };
    }
    if (model.api !== ANTHROPIC_MESSAGES) {
      return {
        refusal: `${named} speaks ${model.api}, and a guest harness needs Anthropic Messages (${ANTHROPIC_MESSAGES}) (ADR-0086)`,
      };
    }
    models[alias] = model;
  }
  return models;
}

/** The ids that a guest harness's Turn may request, each once, `main` first: what `proxy` admits
 * for the Turn (ADR-0086). */
export function admittedModelIds(models: GuestModels): string[] {
  const ids = [models.main.id, ...GUEST_MODEL_ALIASES.map((alias) => models[alias].id)];
  return [...new Set(ids)];
}

/** The candidate of `"cheaper"`: priced, on Anthropic Messages, no more costly than `turnModel` on
 * input and on output; the lowest output cost wins. `turnModel` is the answer when nothing costs less,
 * also when another model has the same price. A `turnModel` with no price has no candidate (a priced model never costs
 * at most 0), so it is the answer then too. */
function cheapest(turnModel: Model<Api>, candidates: readonly Model<Api>[]): Model<Api> {
  let best = turnModel;
  for (const model of candidates) {
    if (model.api !== ANTHROPIC_MESSAGES || !priced(model)) continue;
    if (model.cost.input > turnModel.cost.input || model.cost.output > turnModel.cost.output) continue;
    // Only a model that costs less replaces the Turn's model: a model of the same price does not.
    if (!costsLess(model, turnModel)) continue;
    if (cheaperThan(model, best)) best = model;
  }
  return best;
}

/** Does `a` cost less than `b`: a lower output cost, or the same output cost and a lower input cost. */
function costsLess(a: Model<Api>, b: Model<Api>): boolean {
  return a.cost.output < b.cost.output || (a.cost.output === b.cost.output && a.cost.input < b.cost.input);
}

/** Is `a` before `b`: a lower output cost, then a lower input cost, then the id in sort order. */
function cheaperThan(a: Model<Api>, b: Model<Api>): boolean {
  if (a.cost.output !== b.cost.output) return a.cost.output < b.cost.output;
  if (a.cost.input !== b.cost.input) return a.cost.input < b.cost.input;
  return a.id < b.id;
}

/** A cost of 0 is no price (a custom provider's models have cost 0): such a model is not compared. */
function priced(model: Model<Api>): boolean {
  return model.cost.input > 0 && model.cost.output > 0;
}

function refOf(model: Model<Api>): string {
  return `${model.provider}/${model.id}`;
}
