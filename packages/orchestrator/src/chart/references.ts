// The paths and the references of a Chart (ADR-0070), and the bound of the data that they read and
// write. The door (chart.ts) reads the faults, and the compiled Machine (compile.ts) resolves them.
// There is no evaluation here: a reference is a path that `lookup` walks.

/** One segment of a path: an identifier, or an integer that indexes an array. */
const SEGMENT = /^(?:[A-Za-z_][A-Za-z0-9_-]*|0|[1-9][0-9]*)$/;
/**
 * The largest index that a generic action's `path` may name. At run time a write at an index above
 * the list's length is refused (a list has no holes); this bound refuses at the door a path
 * that no list of a run's data can reach in practice.
 */
export const MAX_PATH_INDEX = 10_000;
/** Segments a path may never walk: they reach the prototype, never the data. */
export const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const ROOTS = ["context", "event", "input"] as const;
type Root = (typeof ROOTS)[number];
/** A placeholder in a Chart string. Its content must be a reference path. */
export const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{([^{}]*)\}\}$/;

/** The faults of a context path (`round`, `ticket.notes`), or undefined when it is one. */
export function pathFault(path: string): string | undefined {
  const segments = path.split(".");
  for (const s of segments) {
    if (!SEGMENT.test(s)) return `"${path}" is not a path: identifiers or integers joined by "."`;
    if (FORBIDDEN_SEGMENTS.has(s)) return `"${path}" walks "${s}", which no path may name`;
  }
  return undefined;
}

/** The fault of a context path that a generic action writes: an index above {@link MAX_PATH_INDEX}. */
export function indexFault(path: string): string | undefined {
  const index = path.split(".").find((s) => /^[0-9]+$/.test(s) && Number(s) > MAX_PATH_INDEX);
  return index === undefined
    ? undefined
    : `"${path}" writes at index ${index}; a path that a generic action writes indexes a list at most at ${MAX_PATH_INDEX}`;
}

/** The faults of a reference (`context.round`), or undefined when it is one. */
export function referenceFault(ref: string): string | undefined {
  const [root, ...rest] = ref.split(".");
  if (!(ROOTS as readonly string[]).includes(root!)) {
    return `"${ref}" is not a reference: it starts at context, event or input (a reference is a path, never an expression)`;
  }
  if (rest.length === 0) return `"${ref}" names a whole root; a reference names a path below it, like "${root}.x"`;
  const fault = pathFault(rest.join("."));
  return fault
    ? `"${ref}" is not a reference: identifiers or integers joined by ".", with no operator or call`
    : undefined;
}

/**
 * The segments of a path: an integer segment is a number, every other a property name. A generic
 * action's `path` is a context path (no `context.` root); a reference keeps its root as segment 0.
 */
export function pathSegments(path: string): Array<string | number> {
  return path.split(".").map((s) => (/^(0|[1-9][0-9]*)$/.test(s) ? Number(s) : s));
}

// --- References -----------------------------------------------------------------------------------

/** Every reference a value makes, as written (`context.round`), in the order met. */
export function referencesOf(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      for (const m of v.matchAll(PLACEHOLDER)) out.push(m[1]!.trim());
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) {
      if ("$ref" in v && typeof (v as { $ref: unknown }).$ref === "string" && Object.keys(v).length === 1) {
        out.push((v as { $ref: string }).$ref);
        return;
      }
      Object.values(v).forEach(walk);
    }
  };
  walk(value);
  return out;
}

/** The value at a reference, walking own properties only. A missing path throws: the door made
 * it impossible, so a throw here is a defect. */
function lookup(ref: string, scope: { context: unknown; event: unknown; input: unknown }): unknown {
  const [root, ...rest] = pathSegments(ref);
  if (!(ROOTS as readonly unknown[]).includes(root)) throw new Error(`Chart reference "${ref}": no root "${root}"`);
  let v: unknown = scope[root as Root];
  for (const seg of rest) {
    if (typeof v !== "object" || v === null || !Object.hasOwn(v, seg) || FORBIDDEN_SEGMENTS.has(String(seg))) {
      throw new Error(`Chart reference "${ref}" resolves to nothing (at "${seg}")`);
    }
    v = (v as Record<string | number, unknown>)[seg];
  }
  if (v === undefined) throw new Error(`Chart reference "${ref}" resolves to nothing`);
  return v;
}

/**
 * The most JSON a Chart's run data may hold, in bytes: its context (its `input` included) and its
 * output. Reaching it settles the body with the `size` ceiling. A kit bound, not a declaration's:
 * the run host saves, serves and feeds this JSON, so it is the host's limit. One interpolation makes
 * at most this many characters too.
 */
export const MAX_CONTEXT_SIZE = 4 * 1024 * 1024;

/**
 * The size of the JSON of `value`, in bytes, or a number above `cap` once the count passes it. A
 * walk with an explicit stack that stops at the cap, and counts a shared reference each time it
 * occurs, as `JSON.stringify` writes it. A list is counted by its length before its items are
 * visited, so a list with holes (a length of millions and no items) costs nothing to measure.
 * `known` holds the sizes of objects that are measured whole: a run's data is never changed in
 * place (the generic actions copy), so a part that a write did not touch is not measured again.
 */
export function jsonSize(value: unknown, cap: number, known?: WeakMap<object, number>): number {
  let total = 0;
  // An object's entry marks where its count starts; its exit records the count in `known`.
  const stack: Array<{ v: unknown } | { done: object; from: number }> = [{ v: value }];
  while (stack.length) {
    const top = stack.pop()!;
    if ("done" in top) {
      known?.set(top.done, total - top.from);
      continue;
    }
    const v = top.v;
    if (typeof v === "string") total += v.length > cap ? v.length : Buffer.byteLength(JSON.stringify(v));
    else if (typeof v === "object" && v !== null) {
      const size = known?.get(v);
      if (size !== undefined) total += size;
      else if (Array.isArray(v)) {
        const from = total;
        total += 2 + v.length;
        if (total > cap) return total;
        if (known) stack.push({ done: v, from });
        for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i] });
      } else {
        const from = total;
        const entries = Object.entries(v);
        total += 2 + entries.length;
        if (total > cap) return total;
        if (known) stack.push({ done: v, from });
        for (const [k, x] of entries) {
          if (x === undefined || typeof x === "function") continue;
          total += Buffer.byteLength(k) + 3;
          stack.push({ v: x });
        }
      }
    } else total += v === undefined ? 0 : String(v).length;
    if (total > cap) return total;
  }
  return total;
}

/** Is the JSON of `value` more than `cap` bytes? {@link jsonSize}, which stops at the cap. */
export function jsonOver(value: unknown, cap: number): boolean {
  return jsonSize(value, cap) > cap;
}

/**
 * How deep a Chart's run data may nest: its context, its output, and each value that a reference
 * resolves in. Reaching it settles the body with the `size` ceiling. xstate and each reader of the
 * run's snapshot walk it with a recursion, so a context 20,000 deep ended the process at the save of
 * its run. A Chart's text (64) and a value that a function returned (64) fit in each other.
 */
export const MAX_CONTEXT_DEPTH = 256;

/**
 * Does `value` nest more than `max` deep? The walk goes at most `max` deep, so a cycle ends it, and
 * it visits a shared object one time. `known` holds the depths of objects that are measured whole, as
 * {@link jsonSize} holds their sizes.
 */
export function nestsDeeper(value: unknown, max: number, known: WeakMap<object, number> = new WeakMap()): boolean {
  /** The depth of `v`, or a number above `room`. */
  const depthOf = (v: unknown, room: number): number => {
    if (typeof v !== "object" || v === null) return 0;
    const seen = known.get(v);
    if (seen !== undefined) return seen;
    if (room <= 0) return 1;
    let below = 0;
    for (const x of Object.values(v)) {
      below = Math.max(below, depthOf(x, room - 1));
      if (below >= room) return below + 1;
    }
    known.set(v, below + 1);
    return below + 1;
  };
  return depthOf(value, max) > max;
}

/** Why a value (`what`, as the detail names it) is more than run data may be, or undefined when it is not. `sizes`
 * and `depths` hold what is measured whole. */
export function boundFault(
  what: string,
  value: unknown,
  sizes?: WeakMap<object, number>,
  depths?: WeakMap<object, number>,
): string | undefined {
  // The size first: it bounds the length of each list that the walk of the depth visits.
  if (jsonSize(value, MAX_CONTEXT_SIZE, sizes) > MAX_CONTEXT_SIZE) {
    return `${what} is more than ${MAX_CONTEXT_SIZE} bytes of JSON; an Open body holds at most that`;
  }
  return nestsDeeper(value, MAX_CONTEXT_DEPTH, depths)
    ? `${what} nests more than ${MAX_CONTEXT_DEPTH} deep; an Open body holds at most that`
    : undefined;
}

/** Run data past {@link MAX_CONTEXT_SIZE} or {@link MAX_CONTEXT_DEPTH}: the body settles with the `size` ceiling. */
export class ChartSizeFault extends Error {}

/**
 * Resolve a value's references against the run's `{ context, event, input }` (ADR-0070). A path walk and
 * string interpolation only: a string that is exactly one placeholder yields the value itself (so
 * an object can be passed); any other string interpolates each value (a string as itself, an
 * object or a list as its JSON, anything else through `String`). `{{` inside DATA is never
 * resolved: the walk reads only the value's own strings, and an inserted value is never read
 * again.
 *
 * What the interpolations of one value make, all its strings together, is at most
 * {@link MAX_CONTEXT_SIZE} characters ({@link ChartSizeFault} past it). Each piece is counted
 * before it is made: two placeholders of one string double it, so an `entry` of such `set`s
 * doubled a string past the heap inside one transition; and a list of many strings that each
 * interpolate one large value made a copy for each string.
 */
export function resolveReferences(
  value: unknown,
  scope: { context: unknown; event: unknown; input: unknown },
): unknown {
  return resolveWithin(value, scope, { made: 0 });
}

function resolveWithin(
  value: unknown,
  scope: { context: unknown; event: unknown; input: unknown },
  budget: { made: number },
): unknown {
  if (typeof value === "string") {
    const whole = WHOLE_PLACEHOLDER.exec(value);
    // One placeholder alone gives the value itself: it makes nothing new.
    if (whole) return lookup(whole[1]!.trim(), scope);
    const tooLarge = () =>
      new ChartSizeFault(
        `an interpolation makes more than ${MAX_CONTEXT_SIZE} characters; an Open body holds at most that`,
      );
    budget.made += value.length;
    if (budget.made > MAX_CONTEXT_SIZE) throw tooLarge();
    return value.replace(PLACEHOLDER, (_m, ref: string) => {
      const v = lookup(ref.trim(), scope);
      if (typeof v === "object" && v !== null && jsonOver(v, MAX_CONTEXT_SIZE - budget.made)) throw tooLarge();
      const piece = typeof v === "string" ? v : typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
      budget.made += piece.length;
      if (budget.made > MAX_CONTEXT_SIZE) throw tooLarge();
      return piece;
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveWithin(v, scope, budget));
  if (typeof value === "object" && value !== null) {
    const ref = (value as { $ref?: unknown }).$ref;
    if (typeof ref === "string" && Object.keys(value).length === 1) return lookup(ref, scope);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveWithin(v, scope, budget)]));
  }
  return value;
}

/**
 * Resolve the source of a generic `set` or `append`: undefined when it is one reference whose
 * path is absent (an optional field the door admitted there), so the write writes nothing and the
 * path keeps what it had; else what {@link resolveReferences} gives.
 */
export function resolveSource(
  value: unknown,
  scope: { context: unknown; event: unknown; input: unknown },
): { value: unknown } | undefined {
  const ref = wholeRefOf(value);
  if (ref !== undefined) {
    try {
      return { value: lookup(ref, scope) };
    } catch {
      return undefined;
    }
  }
  return { value: resolveReferences(value, scope) };
}

/** The reference a value is, when it is one reference alone. */
export function wholeRefOf(v: unknown): string | undefined {
  if (typeof v === "string") return WHOLE_PLACEHOLDER.exec(v)?.[1]!.trim();
  return isRef(v) ? (v as { $ref: string }).$ref : undefined;
}

/** Is this value a reference by itself: `{ "$ref": "..." }` or `"{{...}}"`? */
export function isRef(v: unknown): boolean {
  if (typeof v === "string") return WHOLE_PLACEHOLDER.test(v);
  return (
    typeof v === "object" &&
    v !== null &&
    Object.keys(v).length === 1 &&
    typeof (v as { $ref?: unknown }).$ref === "string"
  );
}
