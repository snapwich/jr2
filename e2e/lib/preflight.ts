// How the @kind tier's scripted models know `jr2 up`'s provider preflight (ADR-0019): `checkModel` in
// `@jr2/harness` offers one tool, `ping`, and asks for it by name, on every scenario's converge. Each
// scripted model answers it at once, and never holds it as a Turn. A black-box tier cannot import the
// tool or the prompt from `@jr2/harness`: `fake-provider.test.ts` pins the copies against the source,
// and `anthropic-script.test.ts` runs the real `checkModel` against the Anthropic wire.

/** The one tool `jr2 up`'s provider preflight offers (`CHECK_TOOL`, `packages/harness/src/provider/provider.ts`). */
export const PREFLIGHT_TOOL = "ping";

/** The preflight's prompt (`checkModel`, `packages/harness/src/provider/provider.ts`), pinned as `PREFLIGHT_TOOL` is. */
export const PREFLIGHT_PROMPT = "Call the ping tool.";

/**
 * A tool that pi's Anthropic Messages client adds to `tools` of each request to a model that can
 * change its tools in a conversation (`DEFERRED_TOOL_PLACEHOLDER`, pi-ai's `anthropic-messages.js`).
 * It has `defer_loading`, so the model never sees it: it is not an offered tool. The preflight of
 * `claude-sonnet-5-5` and `claude-haiku-5-5` carries it.
 */
export const PI_DEFERRED_PLACEHOLDER = "__pi_deferred_placeholder__";

/** `jr2 up`'s provider preflight: it offers the `ping` tool alone (and pi's placeholder, which the
 * model does not see) and asks for it by name. No Menu has a `ping`: a Menu tool names its event. */
export function isPreflight(tools: readonly string[], raw: string): boolean {
  const seen = tools.filter((t) => t !== PI_DEFERRED_PLACEHOLDER);
  return seen.length === 1 && seen[0] === PREFLIGHT_TOOL && raw.includes(PREFLIGHT_PROMPT);
}
