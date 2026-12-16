// A reader of one line in the log form (ADR-0087): `jr2.<family>` and `key=value` pairs, one space
// apart, a value bare or in double quotes with the escapes of the form. The writer is `log-line.ts`
// in `@jr2/orchestrator` and `@jr2/harness`; the CLI imports neither, so the reader is here, and its
// test holds it to the form's vectors.
//
// The reader is strict: a line that is not wholly in the form is no line. A value that a writer
// quoted cannot hold a pair or a line of its own, so a provider's or a server's words in a value
// are read as that value and nothing more.

/** One line read: its family and its pairs, each value with the escapes undone. */
export type ReadLogLine = { family: string; pairs: Map<string, string> };

const HEAD = /^jr2\.([a-z][a-z0-9-]*)/;
const KEY = /^([a-z][a-z0-9_]*)=/;
const BARE = /^[A-Za-z0-9._:/@+,*-]+/;
const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", n: "\n", r: "\r", t: "\t" };

/** The line's family and pairs, or undefined when it is not in the form. A trailing `\r` is not a
 * part of the line. */
export function readLogLine(text: string): ReadLogLine | undefined {
  const line = text.endsWith("\r") ? text.slice(0, -1) : text;
  const head = HEAD.exec(line);
  if (!head) return undefined;
  const pairs = new Map<string, string>();
  let i = head[0].length;
  while (i < line.length) {
    if (line[i] !== " ") return undefined;
    i++;
    const key = KEY.exec(line.slice(i));
    if (!key || pairs.has(key[1]!)) return undefined;
    i += key[0].length;
    if (line[i] === '"') {
      let value = "";
      let j = i + 1;
      for (;;) {
        const c = line[j];
        if (c === undefined) return undefined;
        if (c === '"') break;
        if (c === "\\") {
          const e = line[j + 1];
          if (e === "u") {
            const hex = line.slice(j + 2, j + 6);
            if (!/^[0-9a-f]{4}$/.test(hex)) return undefined;
            value += String.fromCharCode(parseInt(hex, 16));
            j += 6;
            continue;
          }
          const out = e === undefined ? undefined : ESCAPES[e];
          if (out === undefined) return undefined;
          value += out;
          j += 2;
          continue;
        }
        if (c < " " || c > "~") return undefined;
        value += c;
        j++;
      }
      pairs.set(key[1]!, value);
      i = j + 1;
    } else {
      const bare = BARE.exec(line.slice(i));
      if (!bare) return undefined;
      pairs.set(key[1]!, bare[0]);
      i += bare[0].length;
    }
  }
  return { family: head[1]!, pairs };
}

/** The text that a writer gave as parts (`logParts` of `log-line.ts`): `key`, then `key2`, `key3`
 * and so on, joined in their order. Undefined when the line has no `key`. */
export function joinLogParts(pairs: ReadonlyMap<string, string>, key: string): string | undefined {
  const first = pairs.get(key);
  if (first === undefined) return undefined;
  let text = first;
  for (let n = 2; pairs.has(`${key}${n}`); n++) text += pairs.get(`${key}${n}`)!;
  return text;
}
