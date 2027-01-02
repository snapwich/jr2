// The title of a run (ADR-0009): one line that tells a person this run from the others of its
// Workflow. Who starts the run can give it; else a model writes it (runs/run-titles.ts). Each one
// goes through `titleOf`, so a list can show it as it is.

/** The most characters of a title. A longer one is cut, and ends with `…`. */
export const TITLE_MAX = 120;

/** What gives the title of a run that an author's code starts: the text, or a function of the
 * run's input or item. A function that gives `undefined` or `""` gives no title. */
export type TitleFrom<I> = string | ((input: I) => string | undefined);

/** `text` with no half of a surrogate pair, which has no UTF-8 and so no percent encoding. */
export const wellFormed = (text: string): string => Buffer.from(text, "utf8").toString("utf8");

/** `text` as a title: one line, with no control character and no space at its ends, cut at
 * {@link TITLE_MAX}. Undefined for a value that is no text, and for a text with nothing in it. */
export function titleOf(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  // The bound first, so that a huge text costs nothing: a title is short, and the rest is not read.
  const line = wellFormed(text.slice(0, TITLE_MAX * 50))
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  const chars = Array.from(line);
  if (chars.length === 0) return undefined;
  return chars.length <= TITLE_MAX
    ? line
    : `${chars
        .slice(0, TITLE_MAX - 1)
        .join("")
        .trimEnd()}…`;
}

/** The title that an author's {@link TitleFrom} gives for `input`. A function that throws gives none
 * and is told to `onThrow`: a title never costs a run its start. */
export function titleFrom<I>(
  from: TitleFrom<I> | undefined,
  input: I,
  onThrow: (error: unknown) => void,
): string | undefined {
  if (typeof from !== "function") return titleOf(from);
  try {
    return titleOf(from(input));
  } catch (err) {
    onThrow(err);
    return undefined;
  }
}

/** A title as the value of a header: percent-encoded, because a header has ASCII only. */
export const encodeTitle = (title: string): string => encodeURIComponent(title);

/** The title of a header's value, `undefined` for an empty one. Throws on a value whose percent
 * encoding is not correct. */
export function decodeTitle(value: string): string | undefined {
  return titleOf(decodeURIComponent(value));
}
