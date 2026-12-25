// A guest harness as the Orchestrator and `jr2 up` read it (ADR-0086): one normal form, and the
// checks that `jr2 check`, `jr2 up` and the door make before a Turn. The API of a catalog model
// comes from `GUEST_CATALOG`, pi's data at the Harness's pin as plain data, because this package
// has no pi dependency (`just guest-catalog` writes it; `@jr2/harness`'s `guest-catalog.test.ts`
// checks it against pi in the default gate). The model that `"cheaper"` gives is the Harness's to
// find, at admission and in the check pod of `jr2 up`'s provider preflight (ADR-0019). `"cheaper"`
// gives only a model on Anthropic Messages of the Agent's provider, so it cannot make a refusal here.

import type { AgentDefinition, ExtraModels } from "./agent.ts";
import { GUEST_CATALOG } from "./guest-catalog.generated.ts";

export { GUEST_CATALOG };

/** A guest harness in its one normal form: the form that the admission carries to the Harness, and
 * that `jr2 up` gives the check pod. No string form, and `extraModels` always there. */
export type GuestHarnessSpec = { name: "claude-code"; extraModels: ExtraModels };

/** The aliases of a guest harness's models, as data: a record of `extraModels` names only these. */
export const GUEST_MODEL_ALIASES = ["haiku", "sonnet", "opus", "fable"] as const;

/** The wire API of each model of a guest harness: Claude Code sends Anthropic Messages requests. */
export const GUEST_HARNESS_API = "anthropic-messages";

/**
 * The names of the tools of Claude Code, the guest harness (ADR-0086), as the pinned `claude`
 * prints them in a kept entry: one fixed list (ADR-0087). A call of a tool whose name is not in it
 * is `tool other`. A bump of `claude` reads this list again.
 */
export const CLAUDE_CODE_TOOL_NAMES: readonly string[] = Object.freeze([
  "Bash",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "Agent",
  "Task",
  "TodoWrite",
  "WebFetch",
  "Skill",
  "ToolSearch",
]);

/**
 * The normal form of an Agent's `guestHarness`: the string `"claude-code"` and an omitted
 * `extraModels` become `{ name: "claude-code", extraModels: "cheaper" }`. Undefined when the Agent
 * has no guest harness. The one place that holds the default, so the Harness owns none.
 */
export function guestHarnessSpecOf(value: AgentDefinition["guestHarness"]): GuestHarnessSpec | undefined {
  if (value === undefined) return undefined;
  const named = typeof value === "string" ? { name: value } : value;
  return { name: named.name, extraModels: named.extraModels ?? "cheaper" };
}

/**
 * Why a `guestHarness` value is not one that the type allows, or undefined. A definition can come
 * from JavaScript, or from a cast, so the walk checks the shape before it reads the value. The text
 * follows the Agent's name in a refusal.
 */
export function guestHarnessShapeFault(value: unknown): string | undefined {
  const shape =
    'guestHarness is "claude-code" or { name: "claude-code", extraModels? }, where extraModels is "cheaper", ' +
    `"none" or a record of ${GUEST_MODEL_ALIASES.join(", ")} to "<provider>/<modelId>" (ADR-0086)`;
  if (value === "claude-code") return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return `has guestHarness ${JSON.stringify(value)} — ${shape}`;
  }
  const { name, extraModels, ...rest } = value as Record<string, unknown>;
  const extra = Object.keys(rest);
  if (extra.length > 0) return `has guestHarness with the key "${extra[0]}" — ${shape}`;
  if (name !== "claude-code") return `has guestHarness named ${JSON.stringify(name)} — ${shape}`;
  if (extraModels === undefined || extraModels === "cheaper" || extraModels === "none") return undefined;
  if (typeof extraModels !== "object" || extraModels === null || Array.isArray(extraModels)) {
    return `has guestHarness.extraModels ${JSON.stringify(extraModels)} — ${shape}`;
  }
  for (const [alias, ref] of Object.entries(extraModels)) {
    if (!(GUEST_MODEL_ALIASES as readonly string[]).includes(alias)) {
      return `has guestHarness.extraModels with the alias "${alias}" — ${shape}`;
    }
    if (typeof ref !== "string" || !/^[^/\s]+\/\S+$/.test(ref)) {
      return `has guestHarness.extraModels.${alias} ${JSON.stringify(ref)}, which is not "<provider>/<modelId>" (ADR-0086)`;
    }
  }
  return undefined;
}

/** The models that a record of `extraModels` names, by alias, in alias order. None for `"cheaper"`
 * and `"none"`: the Harness finds the model of `"cheaper"`. */
export function namedExtraModels(extraModels: ExtraModels): Array<{ alias: string; model: string }> {
  if (typeof extraModels === "string") return [];
  return GUEST_MODEL_ALIASES.flatMap((alias) => {
    const model = extraModels[alias];
    return model === undefined ? [] : [{ alias, model }];
  });
}

/** The provider of a `<provider>/<modelId>`. */
export function providerOf(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : model;
}

/** Is `<provider>/<modelId>` a model of pi's catalog whose API is Anthropic Messages. The provider
 * is the part before the first slash, as the Harness reads it. */
export function onGuestApi(model: string): boolean {
  const slash = model.indexOf("/");
  const provider = model.slice(0, slash);
  if (slash <= 0 || !Object.hasOwn(GUEST_CATALOG, provider)) return false;
  return GUEST_CATALOG[provider]!.includes(model.slice(slash + 1));
}
