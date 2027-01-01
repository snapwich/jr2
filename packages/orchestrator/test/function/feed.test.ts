// The lines that a function writes to the feed (ADR-0090): the honest pod keeps the rules that the Orchestrator holds it to.

import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFrame, functionFrames, MAX_FEED_LINE } from "../../src/effects/function-wire.ts";
import { feedLines, feedOf } from "../../src/function/feed.ts";

test("a line has no control character, no format character and at most MAX_FEED_LINE characters, and the reader of the Orchestrator takes it", () => {
  const long = "x".repeat(MAX_FEED_LINE + 1);
  const lines = feedLines(`a\tb\r\n\u001b[31mred\u001b[0m\u0000\u0085\u2028ne\u202e\u2066\u200b\ufeffxt\n${long}\n`);
  assert.deepEqual(lines.slice(0, 3), ["a  b", "red", "next"]);
  assert.equal(lines.length, 4);
  assert.equal(lines[3]!.length, MAX_FEED_LINE);
  const reader = functionFrames("script");
  reader.push(encodeFrame({ frame: "started" }));
  for (const text of lines) assert.equal(reader.push(encodeFrame({ frame: "feed", text })).fault, undefined);
});

test("lines above the rate are dropped, and the next line says how many", () => {
  let time = 0;
  const sent: string[] = [];
  const feed = feedOf(
    (line) => sent.push(line),
    () => time,
  );
  feed.write("before");
  assert.deepEqual(sent, []);
  feed.open();
  for (let i = 0; i < 150; i++) feed.write(`line ${i}`);
  assert.equal(sent.length, 100);
  assert.equal(sent[0], "before");
  time = 1000;
  feed.write("later");
  assert.match(sent[100]!, /^\[jr2\] 51 lines of this function are not here/);
  assert.equal(sent[101], "later");
  for (let i = 0; i < 99; i++) feed.write("more");
  feed.close();
  assert.match(sent.at(-1)!, /^\[jr2\] 1 line of this function is not here/);
  feed.write("after the end");
  assert.match(sent.at(-1)!, /1 line/);
});
