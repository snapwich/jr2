// The log form (ADR-0087): the vectors that each implementation is held to, and the claims that no
// value can break a line.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { logLine, logParts, MAX_LOG_VALUE_BYTES, type LogPair, type LogValue } from "../src/log-line.ts";

const here = dirname(fileURLToPath(import.meta.url));

type VectorValue = string | number | null | { hex: string };
type Vector = { name: string; family: string; pairs: [string, VectorValue][]; line?: string };
type PartsVector = {
  name: string;
  key: string;
  lead?: string;
  unit: string;
  times: number;
  tail: string;
  bytes: number[];
};
const vectors = JSON.parse(readFileSync(join(here, "..", "testdata", "log-line-vectors.json"), "utf8")) as {
  lines: Vector[];
  refused: Vector[];
  parts: PartsVector[];
};

const valueOf = (v: VectorValue): LogValue =>
  v === null ? undefined : typeof v === "object" ? Uint8Array.from(Buffer.from(v.hex, "hex")) : v;
const pairsOf = (v: Vector): LogPair[] => v.pairs.map(([k, value]) => [k, valueOf(value)] as const);

for (const v of vectors.lines) {
  test(`vector: ${v.name}`, () => {
    assert.equal(logLine(v.family, pairsOf(v)), v.line);
  });
}

for (const v of vectors.refused) {
  test(`refused: ${v.name}`, () => {
    assert.throws(() => logLine(v.family, pairsOf(v)));
  });
}

for (const v of vectors.parts) {
  test(`parts: ${v.name}`, () => {
    const text = (v.lead ?? "") + v.unit.repeat(v.times) + v.tail;
    const pairs = logParts(v.key, text);
    assert.deepEqual(
      pairs.map(([k]) => k),
      v.bytes.map((_, i) => (i === 0 ? v.key : `${v.key}${i + 1}`)),
    );
    const values = pairs.map(([, value]) =>
      typeof value === "string" ? Buffer.from(value) : Buffer.from(value as Uint8Array),
    );
    assert.deepEqual(
      values.map((b) => b.length),
      v.bytes,
    );
    assert.equal(Buffer.concat(values).toString("utf8"), text);
  });
}

test("the vectors hold each case that the form names", () => {
  const lines = vectors.lines.map((v) => v.line ?? "");
  assert.ok(
    lines.some((l) => l.includes('=""')),
    "an empty value",
  );
  assert.ok(
    lines.some((l) => l.includes("\\ufffd")),
    "invalid UTF-8",
  );
  assert.ok(
    lines.some((l) => / cut=\S+,\S+ msg=/.test(l)),
    "cut= with two keys, before msg=",
  );
  for (const esc of ['\\"', "\\\\", "\\n", "\\r", "\\t", "\\u00e9", "\\ud83d\\ude00"])
    assert.ok(
      lines.some((l) => l.includes(esc)),
      `the escape ${esc}`,
    );
});

/** Reads a line back: its family and its pairs, with each quoted value unescaped. */
function parse(line: string): { family: string; pairs: [string, string][] } {
  const m = /^jr2\.([a-z][a-z0-9-]*)/.exec(line);
  assert.ok(m, `no family: ${line}`);
  const pairs: [string, string][] = [];
  let i = m[0].length;
  while (i < line.length) {
    assert.equal(line[i], " ", `one space between pairs: ${line}`);
    i++;
    const k = /^([a-z][a-z0-9_]*)=/.exec(line.slice(i));
    assert.ok(k, `a key at ${i}: ${line}`);
    i += k[0].length;
    if (line[i] === '"') {
      let j = i + 1;
      let text = "";
      for (;;) {
        const c = line[j]!;
        assert.ok(c !== undefined, "an end quote");
        if (c === '"') break;
        if (c === "\\") {
          const e = line[j + 1]!;
          if (e === "u") {
            text += String.fromCharCode(parseInt(line.slice(j + 2, j + 6), 16));
            j += 6;
            continue;
          }
          text += { '"': '"', "\\": "\\", n: "\n", r: "\r", t: "\t" }[e]!;
          j += 2;
          continue;
        }
        assert.ok(c >= " " && c <= "~", "only printable ASCII in quotes");
        text += c;
        j++;
      }
      pairs.push([k[1]!, text]);
      i = j + 1;
    } else {
      const b = /^[A-Za-z0-9._:/@+,*-]+/.exec(line.slice(i));
      assert.ok(b, `a bare value at ${i}: ${line}`);
      pairs.push([k[1]!, b[0]]);
      i += b[0].length;
    }
  }
  return { family: m[1]!, pairs };
}

test("no value of random bytes adds a pair or a line, and each reads back as its valid UTF-8", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  // Bytes that are likely to make trouble: quotes, backslashes, spaces, `=`, controls, the starts of
  // multi-byte sequences, and continuation bytes.
  const pool = [
    0x22, 0x5c, 0x20, 0x3d, 0x0a, 0x0d, 0x00, 0x7f, 0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x80, 0xff,
  ];
  const fatal = new TextDecoder("utf-8", { fatal: true });
  for (let n = 0; n < 2000; n++) {
    const len = next() % 340;
    const bytes = Uint8Array.from({ length: len }, () => pool[next() % pool.length]!);
    const line = logLine("t", [
      ["kind", "k"],
      ["v", bytes],
      ["msg", "m"],
    ]);
    assert.ok(!/[\n\r]/.test(line), "one line");
    const { family, pairs } = parse(line);
    assert.equal(family, "t");
    const keys = pairs.map(([k]) => k);
    assert.deepEqual(keys, len > MAX_LOG_VALUE_BYTES ? ["kind", "v", "cut", "msg"] : ["kind", "v", "msg"]);
    const text = pairs[1]![1];
    // The pool has no 0xef, so each U+FFFD read back is one byte that was not valid UTF-8.
    const kept = Buffer.byteLength(text.replaceAll("\ufffd", "x"), "utf8");
    assert.ok(kept <= Math.min(len, MAX_LOG_VALUE_BYTES), "the cut keeps at most 300 bytes");
    if (len > MAX_LOG_VALUE_BYTES) assert.ok(kept > MAX_LOG_VALUE_BYTES - 4, "the cut drops less than one code point");
    else assert.equal(kept, len, "a value of 300 bytes or less is whole");
    let valid = true;
    try {
      fatal.decode(bytes);
    } catch {
      valid = false;
    }
    if (valid && len <= MAX_LOG_VALUE_BYTES)
      assert.equal(text, fatal.decode(bytes), "valid UTF-8 reads back as itself");
  }
});

test("a string value is its UTF-8, and a lone surrogate is U+FFFD", () => {
  assert.equal(logLine("t", [["v", "a\ud800b"]]), 'jr2.t v="a\\ufffdb"');
});

test("a value is cut at its UTF-8 bytes, not its characters", () => {
  const line = logLine("t", [["v", "é".repeat(200)]]);
  assert.equal(line, `jr2.t v="${"\\u00e9".repeat(150)}" cut=v`);
});

test("logParts keeps the whole of a long text, its end too, in parts of the bound", () => {
  assert.equal(logLine("t", logParts("stderr", "short")), "jr2.t stderr=short");
  assert.equal(logLine("t", logParts("stderr", "")), 'jr2.t stderr=""');
  assert.deepEqual(logParts("stderr", undefined), []);
  const cause = "Error: ENOMEM: the real cause at the end";
  const tail = "é".repeat(200) + "x".repeat(3800) + cause;
  const pairs = logParts("stderr", tail);
  const line = logLine("harness", [["action", "claude-ended"], ...pairs]);
  assert.ok(!line.includes("cut="), line);
  assert.ok(line.endsWith(`${cause}"`), "the end of the tail is in the line");
  assert.deepEqual(
    pairs.map(([k]) => k),
    ["stderr", ...Array.from({ length: pairs.length - 1 }, (_, i) => `stderr${i + 2}`)],
  );
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const joined = pairs.map(([, v]) => {
    const b = v as Uint8Array;
    assert.ok(b.length <= MAX_LOG_VALUE_BYTES);
    return decoder.decode(b);
  });
  assert.equal(joined.join(""), tail, "each part ends at a UTF-8 boundary, and the parts join to the text");
});
