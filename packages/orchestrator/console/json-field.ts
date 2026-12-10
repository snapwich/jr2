// The start form's multi-line fields (ADR-0033, ADR-0070). An object or array property is JSON of
// its type, parsed. A Chart field is a string, the Chart's TOML text: the door schema marks it with
// `contentMediaType: "application/toml"`, and the form sends its text as given, line breaks and
// all. DOM-free, so the Node test project can read it without the browser libs.

/** One property of a flat object schema, as far as the form reads it. */
export type SchemaProp = { type?: string; enum?: unknown[]; description?: string; contentMediaType?: string };

/** The media type that the door schema states on a Chart field: the server's `CHART_MEDIA_TYPE`. */
export const CHART_MEDIA_TYPE = "application/toml";

/** A Chart field: a string whose media type is a Chart's text. */
export const isChartField = (prop: SchemaProp): boolean =>
  prop.type === "string" && prop.contentMediaType === CHART_MEDIA_TYPE;

/** A Chart field's textarea: the raw text, absent when it holds only white space. The door parses
 *  the text and names each fault, so the form does not check it. */
export function chartField(text: string): string | undefined {
  return text.trim() ? text : undefined;
}

/** An object or array property's textarea, parsed: absent when empty, an error that names the
 *  field when the text is not JSON of the property's type. */
export function jsonField(key: string, prop: SchemaProp, text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`${key}: not valid JSON`);
  }
  const isArray = Array.isArray(parsed);
  const ok = prop.type === "array" ? isArray : parsed !== null && typeof parsed === "object" && !isArray;
  if (!ok) throw new Error(`${key}: must be a JSON ${prop.type}`);
  return parsed;
}
