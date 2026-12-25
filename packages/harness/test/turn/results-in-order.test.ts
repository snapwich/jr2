// The engine part's tool results come in the model's order (`resultsInModelOrder`, ADR-0027,
// ADR-0031): the calls of one model answer can end in another order.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { resultsInModelOrder } from "../../src/turn/turn.ts";

function answer(...ids: string[]): AssistantMessage {
  return {
    role: "assistant",
    content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: {} })),
  } as unknown as AssistantMessage;
}

function result(id: string, text = id): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0,
  };
}

function rig() {
  const written: string[] = [];
  const results = resultsInModelOrder((r) => written.push((r.content[0] as { text: string }).text));
  return { written, results };
}

test("a result waits for each result before it, and is written with them", () => {
  const { written, results } = rig();
  results.answer(answer("a", "b", "c"));
  results.ended(result("c"));
  results.ended(result("b"));
  assert.deepEqual(written, []);
  results.ended(result("a"));
  assert.deepEqual(written, ["a", "b", "c"]);
});

test("a result whose calls before it have ended is written at once (a pick's, before a later call starts)", () => {
  const { written, results } = rig();
  results.answer(answer("a", "b"));
  results.ended(result("a"));
  assert.deepEqual(written, ["a"]);
});

test("two calls with one id take their results in order", () => {
  const { written, results } = rig();
  results.answer(answer("x", "x"));
  results.ended(result("x", "first"));
  results.ended(result("x", "second"));
  assert.deepEqual(written, ["first", "second"]);
});

test("a flush writes the held results in the model's order; a call with no result gets none", () => {
  const { written, results } = rig();
  results.answer(answer("a", "b", "c"));
  results.ended(result("c"));
  results.ended(result("b"));
  results.flush();
  assert.deepEqual(written, ["b", "c"]);
  results.flush();
  assert.deepEqual(written, ["b", "c"]);
});

test("the next model answer flushes the one before it; a result of no call is written at once", () => {
  const { written, results } = rig();
  results.answer(answer("a", "b"));
  results.ended(result("b"));
  results.answer(answer("c"));
  assert.deepEqual(written, ["b"]);
  results.ended(result("z"));
  assert.deepEqual(written, ["b", "z"]);
});
