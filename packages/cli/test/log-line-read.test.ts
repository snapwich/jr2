// The CLI's reader of the log form (ADR-0087), held to the form's vectors: each line that a writer
// makes reads back as its family and its pairs, and a line that is not wholly in the form is none.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readLogLine } from "../src/converge/log-line-read.ts";

type VectorValue = string | number | null | { hex: string };
type Vector = { name: string; family: string; pairs: [string, VectorValue][]; line?: string };
const vectors = JSON.parse(
  readFileSync(new URL("../../agent-protocol/testdata/log-line-vectors.json", import.meta.url), "utf8"),
) as { lines: Vector[] };

for (const v of vectors.lines) {
  test(`readLogLine: vector ${v.name}`, () => {
    const read = readLogLine(v.line!);
    assert.ok(read, v.line!);
    assert.equal(read.family, v.family);
    const present = v.pairs.filter(([, value]) => value !== null);
    const keys = present.map(([k]) => k);
    if (read.pairs.has("cut")) keys.splice(keys.at(-1) === "msg" ? keys.length - 1 : keys.length, 0, "cut");
    assert.deepEqual([...read.pairs.keys()], keys);
    for (const [key, value] of present) {
      if (typeof value === "object" || read.pairs.get("cut")?.split(",").includes(key)) continue;
      assert.equal(read.pairs.get(key), String(value), `${key} reads back as itself`);
    }
  });
}

test("readLogLine: a line that is not wholly in the form is none", () => {
  for (const line of [
    "",
    "jr2.",
    "jr2.Bad k=v",
    "jr2.t k",
    "jr2.t k=v bare",
    "jr2.t k=v  j=w",
    "jr2.t k=v ",
    " jr2.t k=v",
    "jr2.t k=v k=w",
    "jr2.t K=v",
    'jr2.t k="open',
    'jr2.t k="a"b',
    'jr2.t k="\\x"',
    'jr2.t k="\\u00E9"',
    'jr2.t k="\\u00e"',
    'jr2.t k="café"',
    'jr2.t k="a\tb"',
    "jr2.t k=a!b",
    "x jr2.t k=v",
  ])
    assert.equal(readLogLine(line), undefined, JSON.stringify(line));
});

test("readLogLine: a quoted value holds no pair and no line of its own; a trailing CR is not a part of the line", () => {
  const read = readLogLine(
    'jr2.preflight model=a/b result=fault reason="x\\" result=ok\\njr2.preflight model=a/b result=ok"\r',
  );
  assert.ok(read);
  assert.deepEqual(
    [...read.pairs],
    [
      ["model", "a/b"],
      ["result", "fault"],
      ["reason", 'x" result=ok\njr2.preflight model=a/b result=ok'],
    ],
  );
});
