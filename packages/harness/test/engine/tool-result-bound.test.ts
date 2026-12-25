// The bound on the tool results of a model answer (`tool-result-bound.ts`): a result that each
// tool's own bound keeps is as it was; a result's text past 128 KiB, and the results of one model
// answer past their bound, are cut with jr2's words; an image that does not fit is a line of text.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import type { EngineTool, EngineToolResult } from "../../src/engine/engine.ts";
import {
  ANSWER_CUT_MARK,
  ANSWER_IMAGE_TEXT,
  AnswerResults,
  RESULT_CUT_MARK,
  TOOL_RESULT_TEXT_BYTES,
} from "../../src/engine/tool-result-bound.ts";

/** A tool that answers `result`, or throws `error`. */
function tool(result: EngineToolResult | Error): EngineTool {
  return {
    name: "t",
    description: "a tool",
    parameters: Type.Object({}),
    shared: true,
    execute: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

const text = (t: string): EngineToolResult => ({ content: [{ type: "text", text: t }] });

test("a result within the bounds is the same result, and the tool keeps its declaration", async () => {
  const results = new AnswerResults();
  const original = tool(text("hello"));
  const bounded = results.bound(original);
  assert.equal(bounded.name, "t");
  assert.equal(bounded.shared, true);
  assert.deepEqual(await bounded.execute("c", {} as never), text("hello"));
});

test("a result's text past 128 KiB is cut, with jr2's mark", async () => {
  const results = new AnswerResults();
  const out = await results.bound(tool(text("x".repeat(TOOL_RESULT_TEXT_BYTES * 3)))).execute("c", {} as never);
  const first = out.content[0];
  assert.ok(first?.type === "text");
  assert.ok(Buffer.byteLength(first.text) <= TOOL_RESULT_TEXT_BYTES, `${Buffer.byteLength(first.text)} bytes`);
  assert.ok(first.text.endsWith(`\n${RESULT_CUT_MARK}`));
});

test("an error's text is cut as a result's is, and a short one is the same error", async () => {
  const results = new AnswerResults();
  const short = new Error("no such file");
  await assert.rejects(results.bound(tool(short)).execute("c", {} as never), (err) => err === short);
  await assert.rejects(
    results.bound(tool(new Error("e".repeat(TOOL_RESULT_TEXT_BYTES * 2)))).execute("c", {} as never),
    (err: Error) => err.message.endsWith(RESULT_CUT_MARK),
  );
});

test("the results of one model answer hold at most the answer's bound; the next model answer starts a new count", async () => {
  const results = new AnswerResults(1000, 600);
  const call = () => results.bound(tool(text("y".repeat(500)))).execute("c", {} as never);
  const one = await call();
  const two = await call();
  const three = await call();
  assert.equal((one.content[0] as { text: string }).text.length, 500);
  assert.equal((two.content[0] as { text: string }).text.length, 500);
  assert.equal((three.content[0] as { text: string }).text, ANSWER_CUT_MARK, "nothing is left for a third");
  results.answer();
  assert.equal(((await call()).content[0] as { text: string }).text.length, 500);
});

test("an image that does not fit in the model answer's bound is a line of jr2's text; one that fits stays", async () => {
  const results = new AnswerResults(1000, 600);
  const image = (n: number) => ({ type: "image" as const, data: "A".repeat(n), mimeType: "image/png" });
  const out = await results
    .bound(tool({ content: [{ type: "text", text: "two images" }, image(800), image(800)] }))
    .execute("c", {} as never);
  assert.deepEqual(
    out.content.map((c) => c.type),
    ["text", "image", "text"],
  );
  assert.equal((out.content[2] as { text: string }).text, ANSWER_IMAGE_TEXT);
});

test("a Menu pick's answer has no bound of one result: past 128 KiB it stays whole, and only the model answer's bound cuts it", async () => {
  const results = new AnswerResults(TOOL_RESULT_TEXT_BYTES * 4);
  const long = "z".repeat(TOOL_RESULT_TEXT_BYTES * 2);
  const out = await results.bound(tool(text(long)), false).execute("c", {} as never);
  assert.equal((out.content[0] as { text: string }).text, long);
  const cut = await results.bound(tool(text(long + long)), false).execute("c", {} as never);
  const left = (cut.content[0] as { text: string }).text;
  assert.ok(left.endsWith(`\n${ANSWER_CUT_MARK}`), "the model answer's bound cuts it, with its mark");
  assert.ok(Buffer.byteLength(left) <= TOOL_RESULT_TEXT_BYTES * 2, `${Buffer.byteLength(left)} bytes`);
});
