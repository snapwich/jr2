// Bounded reads of an answer that another party chooses the length of (a Harness's stream, a
// collector's answer). The Orchestrator is one process for the Instance, so no such read keeps more
// than a bound in memory, whatever the other side sends.

/**
 * The text of an answer's body when it is at most `max` bytes, else `undefined`. A
 * `content-length` above `max` reads nothing; else the body is read until it ends or passes `max`,
 * and then it is cancelled. So at most `max` bytes (and one chunk) are held.
 */
export async function boundedText(res: Response, max: number): Promise<string | undefined> {
  if (res.body === null) return "";
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    await res.body.cancel().catch(() => {});
    return undefined;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The bounds of {@link jsonArrayElements}. */
export type ElementBounds = {
  /** The most characters of the JSON text of one string that are kept; the rest of it is skipped. */
  stringMax: number;
  /** The most characters of the JSON text of one element, after its strings are cut. An element
   * above it is skipped whole. */
  elementMax: number;
};

const STRUCTURE = /["{}[\]]/g;
const STRING_END = /["\\]/g;

/**
 * Each element of the JSON array that `body` streams, parsed, with each string in it cut to the
 * first `stringMax` characters of its JSON text, and with each element above `elementMax` left
 * out. The body is read as it comes, so the memory that the read holds is about one element,
 * whatever the length of the answer or of one string in it. Throws when the text is not a JSON
 * array of objects and arrays.
 */
export async function* jsonArrayElements(
  body: ReadableStream<Uint8Array>,
  bounds: ElementBounds,
): AsyncGenerator<unknown, void, undefined> {
  const decoder = new TextDecoder("utf-8");
  /** "before" the `[`, "between" two elements, "in" one, "after" the `]`. */
  let where: "before" | "between" | "in" | "after" = "before";
  let depth = 0;
  let inString = false;
  let parts: string[] = [];
  let size = 0;
  let oversize = false;
  let stringKept = 0;
  let stringCut = false;
  /** The start of an escape that the last chunk cut. */
  let carry = "";

  const keep = (text: string): void => {
    if (oversize) return;
    size += text.length;
    if (size > bounds.elementMax) {
      oversize = true;
      parts = [];
      return;
    }
    parts.push(text);
  };
  const keepInString = (text: string, whole: boolean): void => {
    if (stringCut) return;
    const room = bounds.stringMax - stringKept;
    if (text.length <= room) {
      stringKept += text.length;
      keep(text);
      return;
    }
    stringCut = true;
    // An escape is kept whole or not at all, so the cut text is still JSON.
    if (whole || room <= 0) return;
    let cut = room;
    const last = text.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut--; // no half of a surrogate pair
    stringKept += cut;
    keep(text.slice(0, cut));
  };

  const scan = function* (chunk: string): Generator<unknown, void, undefined> {
    let i = 0;
    while (i < chunk.length) {
      if (where !== "in") {
        const c = chunk[i]!;
        i++;
        if (c === " " || c === "\n" || c === "\r" || c === "\t") continue;
        if (where === "before" && c === "[") {
          where = "between";
          continue;
        }
        if (where === "between" && c === ",") continue;
        if (where === "between" && c === "]") {
          where = "after";
          continue;
        }
        if (where === "between" && (c === "{" || c === "[")) {
          where = "in";
          depth = 1;
          parts = [];
          size = 0;
          oversize = false;
          keep(c);
          continue;
        }
        throw new Error("the answer is not a JSON array of objects");
      }
      if (inString) {
        STRING_END.lastIndex = i;
        const m = STRING_END.exec(chunk);
        const end = m ? m.index : chunk.length;
        if (end > i) keepInString(chunk.slice(i, end), false);
        if (!m) return;
        if (chunk[end] === '"') {
          inString = false;
          keep('"');
          i = end + 1;
          continue;
        }
        // An escape: `\x`, or `\uXXXX`. One that the chunk cuts waits for the next chunk.
        const need = chunk[end + 1] === "u" ? 6 : 2;
        if (end + need > chunk.length) {
          carry = chunk.slice(end);
          return;
        }
        keepInString(chunk.slice(end, end + need), true);
        i = end + need;
        continue;
      }
      STRUCTURE.lastIndex = i;
      const m = STRUCTURE.exec(chunk);
      const end = m ? m.index : chunk.length;
      if (end > i) keep(chunk.slice(i, end));
      if (!m) return;
      const c = chunk[end]!;
      i = end + 1;
      keep(c);
      if (c === '"') {
        inString = true;
        stringKept = 0;
        stringCut = false;
      } else if (c === "{" || c === "[") {
        depth++;
      } else if (--depth === 0) {
        where = "between";
        if (!oversize) yield JSON.parse(parts.join(""));
        parts = [];
      }
    }
  };

  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = carry + (done ? decoder.decode() : decoder.decode(value, { stream: true }));
      carry = "";
      yield* scan(text);
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  // `scan` moves `where`: the type that the compiler narrowed here is not the one at the end.
  if ((where as string) !== "after" || carry !== "") throw new Error("the answer is not a whole JSON array");
}
