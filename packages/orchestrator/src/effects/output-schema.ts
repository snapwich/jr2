// What `http` and `mcp` share for an answer (ADR-0067): its bound, which the place of the Effect sets when the
// author names none, and the `output` schema, which gives a parsed `value` in place of the raw answer.

import type { z } from "zod";
import type { HttpParts, McpParts } from "./effect.ts";
import { MAX_HTTP_BODY_BYTES } from "./effector-wire.ts";
import { DEFAULT_QUERY_BODY_BYTES } from "./function-wire.ts";

/** The default of `maxBody` for a state. */
const STATE_BODY_BYTES = 64 << 10;
/** The default of `maxBody` for a state with an `output` schema. */
const STATE_OUTPUT_BODY_BYTES = 1 << 20;
/** The most bytes of a `value` as JSON: the run's ledger and its snapshot hold it (ADR-0007, ADR-0067). */
export const MAX_VALUE_BYTES = 1 << 20;
/** The most characters of what a schema says about an answer: a settled row keeps its reason. */
const MAX_SAID = 1000;

/** The `maxBody` that an author wrote, checked: at most the bound of the Effector's wire. */
export function authorMaxBody(kind: "http" | "mcp", maxBody: number | undefined): { maxBody?: number } {
  if (maxBody === undefined) return {};
  if (!Number.isInteger(maxBody) || maxBody <= 0 || maxBody > MAX_HTTP_BODY_BYTES) {
    throw new Error(`${kind}({ maxBody }): a positive number of bytes, at most ${MAX_HTTP_BODY_BYTES} (16 MiB)`);
  }
  return { maxBody };
}

/** The bound of the answer of an Effect: the author's, else the default of the place (ADR-0067). `query()` puts that of a
 * Query into the parts of each call, so whatever reads those parts later needs no place. */
export function maxBodyOf(
  parts: Pick<HttpParts | McpParts, "maxBody" | "output">,
  place: "state" | "query" = "state",
): number {
  if (parts.maxBody !== undefined) return parts.maxBody;
  if (place === "query") return DEFAULT_QUERY_BODY_BYTES;
  return parts.output ? STATE_OUTPUT_BODY_BYTES : STATE_BODY_BYTES;
}

/** The bounds of an answer that a definition does not fix, because the place of the Effect does. */
export type AnswerBounds = {
  /** The bound that the answer was read with, for the text of a refusal. */
  readonly maxBody: number;
  /** The most bytes of the `value` as JSON. */
  readonly maxValue: number;
};

/** The bounds of the answer of an Effect in a state, whose value the run's ledger and its snapshot hold. */
export const stateBounds = (parts: Pick<HttpParts | McpParts, "maxBody" | "output">): AnswerBounds => ({
  maxBody: maxBodyOf(parts),
  maxValue: MAX_VALUE_BYTES,
});

/** The marks of a definition: `reads` implies `idempotent`, so the two may not disagree. */
export function marksOf(
  what: string,
  marks: { idempotent?: boolean; reads?: boolean },
): { idempotent: boolean; reads?: true } {
  if (marks.reads !== true) return { idempotent: marks.idempotent === true };
  if (marks.idempotent === false) {
    throw new Error(
      `${what}: \`reads: true\` says that the call changes nothing, so it is safe to send again — do not write ` +
        "`idempotent: false` beside it (ADR-0067)",
    );
  }
  return { idempotent: true, reads: true };
}

/** The mark of the parts that a definition has an `output` schema, which is checked here. */
export function outputMark(what: string, schema: unknown): { output?: true } {
  if (schema === undefined) return {};
  if (typeof (schema as { safeParse?: unknown } | null)?.safeParse !== "function") {
    throw new Error(`${what}: \`output\` is a zod schema`);
  }
  return { output: true };
}

const cut = (text: string): string => (text.length <= MAX_SAID ? text : `${text.slice(0, MAX_SAID)}…`);

/** What an `output` schema makes of an answer: the value, or why there is none. It never throws: the call went out, so
 * a schema that throws is `invalid` too, and the Machine learns that. */
export type Parsed = { value: unknown } | { reason: string };

/** The value that the schema gives for a text, read as JSON. `what` names the text. */
export function parseText(schema: z.ZodType, what: string, text: string, maxValue = MAX_VALUE_BYTES): Parsed {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { reason: `${what} is not JSON: ${cut((error as Error).message)}` };
  }
  return parseJson(schema, what, json, maxValue);
}

/** The value that the schema gives for a JSON value. `what` names it. */
export function parseJson(schema: z.ZodType, what: string, json: unknown, maxValue = MAX_VALUE_BYTES): Parsed {
  try {
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const said = parsed.error.issues
        .slice(0, 10)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      return { reason: `the output schema refused ${what} — ${cut(said)}` };
    }
    // The value is kept as JSON, so one that JSON changes would differ after a restart.
    const fault = notPlain(parsed.data);
    if (fault !== undefined) return { reason: `the output schema gave a value that is not plain JSON: ${fault}` };
    const bytes = Buffer.byteLength(JSON.stringify(parsed.data), "utf8");
    if (bytes > maxValue) {
      return { reason: `the value is ${bytes} bytes as JSON, and a value has at most ${maxValue}` };
    }
    return { value: parsed.data };
  } catch (error) {
    return { reason: `the output schema did not read ${what}: ${cut(String((error as Error)?.message ?? error))}` };
  }
}

/** Why a value is not one that JSON gives back as it is, or undefined. A key whose value is `undefined` is one: JSON
 * leaves it out. */
export function notPlain(value: unknown, path = "(root)"): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : `${path} is ${value}`;
  if (typeof value !== "object") return `${path} is ${typeof value}`;
  const child = (key: string): string => (path === "(root)" ? key : `${path}.${key}`);
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const fault = notPlain(item, child(String(i)));
      if (fault !== undefined) return fault;
    }
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype)
    return `${path} is a ${value.constructor?.name ?? "class instance"}`;
  for (const [key, item] of Object.entries(value)) {
    const fault = item === undefined ? undefined : notPlain(item, child(key));
    if (fault !== undefined) return fault;
  }
  return undefined;
}
