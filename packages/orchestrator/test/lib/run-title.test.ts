// The title of a run as text (ADR-0009): one line, bounded, and whole through a header.

import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeTitle, encodeTitle, titleFrom, titleOf, TITLE_MAX } from "../../src/lib/run-title.ts";

test("a title is one line with no control character, and a longer one is cut with an ellipsis", () => {
  assert.equal(titleOf("  Fix\r\n\tthe   \u0007login\u2028page "), "Fix the login page");
  const long = titleOf("é".repeat(500))!;
  assert.equal(Array.from(long).length, TITLE_MAX);
  assert.ok(long.endsWith("é…"));
  assert.equal(titleOf("x".repeat(TITLE_MAX)), "x".repeat(TITLE_MAX), "a title of the most length is whole");
  // The cut is between characters, never in one.
  assert.equal(titleOf("😀".repeat(200)), `${"😀".repeat(TITLE_MAX - 1)}…`);
});

test("a value that is no text, or a text with nothing in it, is no title", () => {
  for (const value of [undefined, null, 7, {}, "", " \n\t "]) assert.equal(titleOf(value), undefined);
});

test("a title goes through a header whole, also one with half of a surrogate pair", () => {
  for (const title of ["100% of #42", "Ünïcode 😀", 'a "quoted" title']) {
    const value = encodeTitle(titleOf(title)!);
    assert.match(value, /^[\x21-\x7e]+$/);
    assert.equal(decodeTitle(value), title);
  }
  assert.equal(decodeTitle(encodeTitle(titleOf("half \ud83d")!)), "half \ufffd");
  assert.equal(decodeTitle(""), undefined);
  assert.throws(() => decodeTitle("100%"), URIError);
  // The longest value, which the wire to the Effector bounds.
  assert.ok(encodeTitle(titleOf("😀".repeat(200))!).length <= 1440);
});

test("an author's function gives the title, and one that throws gives none", () => {
  const faults: unknown[] = [];
  const fault = (err: unknown) => void faults.push(err);
  assert.equal(titleFrom("Nightly", {}, fault), "Nightly");
  assert.equal(
    titleFrom((i: { n: number }) => `#${i.n}`, { n: 7 }, fault),
    "#7",
  );
  assert.equal(
    titleFrom(() => undefined, {}, fault),
    undefined,
  );
  assert.equal(titleFrom(undefined, {}, fault), undefined);
  assert.deepEqual(faults, []);
  const broken = (i: { user?: { name: string } }): string => i.user!.name;
  assert.equal(titleFrom(broken, {}, fault), undefined);
  assert.equal(faults.length, 1);
});
