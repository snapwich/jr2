// The brand of a Gate slot (ADR-0011), alone in its module: the walk (setup.ts, party.ts,
// effect-checks.ts) and the Chart door read it, and gate.ts imports the registration table, which
// imports party.ts. A leaf with no imports lets each of them ask without a cycle.

/** Is this actor logic a Gate slot (`gate({ … })`)? A duck test on the brand, as `isAgent` is. */
export function isGateSlotLogic(logic: unknown): boolean {
  if (typeof logic !== "object" || logic === null) return false;
  const parts = (logic as { gateSlot?: { delivers?: unknown } }).gateSlot;
  return typeof parts === "object" && parts !== null && Array.isArray(parts.delivers);
}

/** Does this invoke run a Gate: the plain `gate`, or a Gate slot? */
export function isGateInvoke(inv: { src?: unknown } | undefined, actors: Record<string, unknown>): boolean {
  if (inv?.src === "gate") return true;
  return typeof inv?.src === "string" && isGateSlotLogic(actors[inv.src]);
}

/** The input that an author wrote on a Gate invoke, by the input function that the walk wraps it in
 * (setup.ts). The metrics read it to find a `gate` name that is a literal of the Machine
 * (ADR-0087). */
const authoredInputs = new WeakMap<object, unknown>();

/** Mark `wrapped` as the walk's wrapper of the author's Gate input `authored`. */
export function markAuthoredGateInput<T extends object>(wrapped: T, authored: unknown): T {
  authoredInputs.set(wrapped, authored);
  return wrapped;
}

/** The `gate` name that a Gate invoke's input gives as a literal string, or undefined: an input
 * function that the author wrote can compute its name from the run's data. */
export function literalGateName(input: unknown): string | undefined {
  const authored = typeof input === "function" && authoredInputs.has(input) ? authoredInputs.get(input) : input;
  if (typeof authored !== "object" || authored === null) return undefined;
  const gate = (authored as { gate?: unknown }).gate;
  return typeof gate === "string" && gate !== "" ? gate : undefined;
}
