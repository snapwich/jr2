// The admission's check of a guest harness (ADR-0086): a Turn of an Agent with a guest harness runs
// only on a model that the guest harness can use. `jr2 check` and `jr2 up` refused the definition's
// model before the converge; a Dial `model` of the Turn reaches the Harness first here.

import type { Models } from "@earendil-works/pi-ai";
import { guestCatalogOf, guestModelsFor } from "./guest-models.ts";
import { resolveModel } from "../provider/provider.ts";
import type { ResolvedDefinition } from "../wire/spec.ts";

/**
 * Why this Turn of an Agent with a guest harness cannot run, or undefined: the Agent has no
 * Sandbox (`workspace: "none"`, or the Instance Harness: `sandbox` false), or the Turn's model (the Dials applied) or a model of `extraModels`
 * is not one that the guest harness can use (`guestModelsFor`'s refusal). Undefined for an Agent
 * with no guest harness, and for a model that resolves to nothing, which `admissionFault` names.
 */
export function guestAdmissionFault(
  models: Models,
  resolved: ResolvedDefinition,
  sandbox: boolean,
): string | undefined {
  const guest = resolved.guestHarness;
  if (guest === undefined) return undefined;
  if (resolved.workspace === "none") {
    return (
      'the Agent has a guest harness and workspace: "none" — a guest harness runs in the Agent\'s Sandbox, and a ' +
      '"none" Agent has none (ADR-0086, ADR-0031)'
    );
  }
  if (!sandbox) {
    return "the Agent has a guest harness, and the Instance Harness has no Sandbox to run it in (ADR-0086)";
  }
  let turnModel;
  try {
    turnModel = resolveModel(models, resolved.model);
  } catch {
    return undefined;
  }
  const guestModels = guestModelsFor(turnModel, guest.extraModels, guestCatalogOf(models));
  if ("refusal" in guestModels) {
    return `the Turn's model "${resolved.model}" cannot run the Agent's guest harness (${guest.name}): ${guestModels.refusal}`;
  }
  return undefined;
}
