// The log form of jr2 (ADR-0087): one line is a family and key=value pairs, and nothing else.
//
//   jr2.<family> [level=] [action=|kind=] [run=] <facts> [cut=] [msg=]
//
// 1. A line starts `jr2.<family>`. A family matches `[a-z][a-z0-9-]*`.
// 2. Then only `key=value` pairs, one space apart. No bare words and no timestamp.
// 3. A key matches `[a-z][a-z0-9_]*` and comes once at most.
// 4. The order: `level=` when the line has one, then `action=` or `kind=` when the line has one,
//    then `run=`, then the facts, then `cut=`, then `msg=`.
// 5. A value is bare only if it is not empty and matches `[A-Za-z0-9._:/@+,*-]+`. Each other value
//    goes in double quotes.
// 6. In quotes: `\"`, `\\`, `\n`, `\r`, `\t`, and `\uXXXX` (lower-case hex) for each other code
//    point outside printable ASCII; a code point above U+FFFF is its UTF-16 pair, `\uXXXX\uXXXX`.
//    Each byte that is not a part of valid UTF-8 becomes `\ufffd`, one for each byte.
// 7. Each value is cut at `MAX_LOG_VALUE_BYTES` bytes, at a UTF-8 boundary, before the escape. Then
//    `cut=<key>[,<key>]` names the cut keys.
// 8. Every value goes through rules 5 to 7, so a value from a Sandbox, a provider, a remote or a
//    person cannot add a pair or a line.
//
// The family and the keys are words of jr2's code, so a wrong one is an error of the code: the
// function throws. A value is never refused.
//
// ONE SOURCE, TWO COPIES. This file is in `@jr2/orchestrator` and `@jr2/harness`, byte for byte
// (`wire.ts` says why neither package depends on the other). `test/lib/shared-files.test.ts` in
// `@jr2/orchestrator` fails when the two differ. Change one, copy it to the other.
// `test/lib/log-line-vectors.json` in `@jr2/orchestrator` holds the lines that each implementation of
// the form must make.

/** One value of a pair. A string is UTF-8 encoded first (a lone surrogate becomes U+FFFD); a
 * `Uint8Array` is taken as bytes as they are, which can be invalid UTF-8; a number is its
 * JavaScript spelling. An `undefined` value leaves its pair out of the line. */
export type LogValue = string | number | Uint8Array | undefined;

/** One pair of a line: a key and its value. */
export type LogPair = readonly [key: string, value: LogValue];

/** The most bytes of one value, before the escape (rule 7). */
export const MAX_LOG_VALUE_BYTES = 300;

const FAMILY = /^[a-z][a-z0-9-]*$/;
const KEY = /^[a-z][a-z0-9_]*$/;
const HEADS = new Set(["action", "kind"]);
const encoder = new TextEncoder();

/** The line of `family` with `pairs` in their order, by rules 1 to 8. A pair whose value is
 * `undefined` is left out. Throws when the family or a key is not of the form, when a key comes
 * twice, when the order of rule 4 is not kept, or when a pair is named `cut` (the function writes
 * it). */
export function logLine(family: string, pairs: readonly LogPair[]): string {
  if (!FAMILY.test(family)) throw new Error(`log line: the family ${JSON.stringify(family)} is not of the form`);
  const seen = new Set<string>();
  for (const [key] of pairs) {
    if (!KEY.test(key)) throw new Error(`log line jr2.${family}: the key ${JSON.stringify(key)} is not of the form`);
    if (key === "cut") throw new Error(`log line jr2.${family}: the key cut is written by the log line`);
    if (seen.has(key)) throw new Error(`log line jr2.${family}: the key ${key} comes twice`);
    seen.add(key);
  }
  const present = pairs.filter((p) => p[1] !== undefined);
  const headAt = present[0]?.[0] === "level" ? 1 : 0;
  const runAt = present[headAt] && HEADS.has(present[headAt][0]) ? headAt + 1 : headAt;
  present.forEach(([key], i) => {
    if (key === "level" && i !== 0) throw new Error(`log line jr2.${family}: level= must come first`);
    if (HEADS.has(key) && i !== headAt)
      throw new Error(`log line jr2.${family}: ${key}= must come first, or after level=`);
    if (key === "run" && i !== runAt)
      throw new Error(`log line jr2.${family}: run= must come after level=, action= or kind=, or first`);
    if (key === "msg" && i !== present.length - 1) throw new Error(`log line jr2.${family}: msg= must come last`);
  });

  const words = [`jr2.${family}`];
  const cut: string[] = [];
  let msg: string | undefined;
  for (const [key, value] of present) {
    const bytes = bytesOf(value as Exclude<LogValue, undefined>);
    const kept = cutAt(bytes, MAX_LOG_VALUE_BYTES);
    if (kept.length < bytes.length) cut.push(key);
    const word = `${key}=${render(kept)}`;
    if (key === "msg") msg = word;
    else words.push(word);
  }
  if (cut.length > 0) words.push(`cut=${cut.join(",")}`);
  if (msg !== undefined) words.push(msg);
  return words.join(" ");
}

/** A text that can be longer than `MAX_LOG_VALUE_BYTES`, and whose every byte matters (a program's
 * last stderr, a reason that a person reads), as pairs: `key` with its first bytes, then `key2`,
 * `key3` and so on with the rest, each at most `MAX_LOG_VALUE_BYTES` bytes and cut at a UTF-8
 * boundary. No part is cut by rule 7, so the line keeps the whole text; a reader joins the parts in
 * their order. An `undefined` text gives no pair; an empty text is one empty part. */
export function logParts(key: string, text: string | undefined): LogPair[] {
  if (text === undefined) return [];
  let bytes = encoder.encode(text);
  if (bytes.length === 0) return [[key, ""]];
  const pairs: LogPair[] = [];
  for (let n = 1; bytes.length > 0; n++) {
    const part = cutAt(bytes, MAX_LOG_VALUE_BYTES);
    pairs.push([n === 1 ? key : `${key}${n}`, part]);
    bytes = bytes.subarray(part.length);
  }
  return pairs;
}

function bytesOf(value: string | number | Uint8Array): Uint8Array {
  if (value instanceof Uint8Array) return value;
  return encoder.encode(typeof value === "number" ? String(value) : value);
}

/** The length of the unit of UTF-8 at `i`: a valid encoded code point (1 to 4 bytes), or 1 for a
 * byte that does not start one. The same as Go's `utf8.DecodeRune`. */
function unitAt(b: Uint8Array, i: number): { cp: number; len: number } {
  const b0 = b[i]!;
  const invalid = { cp: -1, len: 1 };
  const cont = (j: number, lo = 0x80, hi = 0xbf) => i + j < b.length && b[i + j]! >= lo && b[i + j]! <= hi;
  if (b0 < 0x80) return { cp: b0, len: 1 };
  if (b0 >= 0xc2 && b0 <= 0xdf) return cont(1) ? { cp: ((b0 & 0x1f) << 6) | (b[i + 1]! & 0x3f), len: 2 } : invalid;
  if (b0 >= 0xe0 && b0 <= 0xef) {
    const lo = b0 === 0xe0 ? 0xa0 : 0x80;
    const hi = b0 === 0xed ? 0x9f : 0xbf;
    if (!cont(1, lo, hi) || !cont(2)) return invalid;
    return { cp: ((b0 & 0x0f) << 12) | ((b[i + 1]! & 0x3f) << 6) | (b[i + 2]! & 0x3f), len: 3 };
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    const lo = b0 === 0xf0 ? 0x90 : 0x80;
    const hi = b0 === 0xf4 ? 0x8f : 0xbf;
    if (!cont(1, lo, hi) || !cont(2) || !cont(3)) return invalid;
    const cp = ((b0 & 0x07) << 18) | ((b[i + 1]! & 0x3f) << 12) | ((b[i + 2]! & 0x3f) << 6) | (b[i + 3]! & 0x3f);
    return { cp, len: 4 };
  }
  return invalid;
}

/** The longest start of `b` of at most `max` bytes that does not end inside a unit of UTF-8. */
function cutAt(b: Uint8Array, max: number): Uint8Array {
  if (b.length <= max) return b;
  let end = 0;
  while (end < b.length) {
    const { len } = unitAt(b, end);
    if (end + len > max) break;
    end += len;
  }
  return b.subarray(0, end);
}

/** Rule 5: these bytes, and at least one of them, give a bare value. */
const isBare = (b: Uint8Array): boolean =>
  b.length > 0 &&
  b.every(
    (c) =>
      (c >= 0x30 && c <= 0x39) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      c === 0x2e || // .
      c === 0x5f || // _
      c === 0x3a || // :
      c === 0x2f || // /
      c === 0x40 || // @
      c === 0x2b || // +
      c === 0x2c || // ,
      c === 0x2a || // *
      c === 0x2d, // -
  );

const hex4 = (n: number) => `\\u${n.toString(16).padStart(4, "0")}`;

/** Rules 5 and 6. */
function render(b: Uint8Array): string {
  if (isBare(b)) return String.fromCharCode(...b);
  let out = '"';
  for (let i = 0; i < b.length; ) {
    const { cp, len } = unitAt(b, i);
    i += len;
    if (cp === 0x22) out += '\\"';
    else if (cp === 0x5c) out += "\\\\";
    else if (cp === 0x0a) out += "\\n";
    else if (cp === 0x0d) out += "\\r";
    else if (cp === 0x09) out += "\\t";
    else if (cp >= 0x20 && cp <= 0x7e) out += String.fromCharCode(cp);
    else if (cp < 0) out += hex4(0xfffd);
    else if (cp > 0xffff) {
      const v = cp - 0x10000;
      out += hex4(0xd800 + (v >> 10)) + hex4(0xdc00 + (v & 0x3ff));
    } else out += hex4(cp);
  }
  return out + '"';
}
