// The Harness's check of a call of an exec, against the examples that `@jr2/agent-protocol` holds for the two
// sides of the wire (ADR-0090).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { callNumberOf, execCallFault } from "../../src/wire/exec-call.ts";

const examples = JSON.parse(
  readFileSync(new URL("../../../agent-protocol/testdata/exec-calls.json", import.meta.url), "utf8"),
) as { requests: Record<string, unknown>; reject: { requests: Record<string, unknown> } };

test("each request of the examples is taken, and each reject is refused", () => {
  const good = Object.entries(examples.requests);
  const bad = Object.entries(examples.reject.requests);
  assert.ok(good.length >= 5 && bad.length >= 15);
  for (const [name, head] of good) assert.equal(execCallFault(head), undefined, name);
  for (const [name, head] of bad) assert.equal(typeof execCallFault(head), "string", name);
  for (const head of [null, [], "program", { call: "constructor", path: "a" }]) assert.ok(execCallFault(head));
});

test("the number of a call is 1 to 10000", () => {
  assert.deepEqual(["1", "10000"].map(callNumberOf), [1, 10_000]);
  for (const text of ["0", "10001", "01", "1.0", "-1", "", "x"]) assert.equal(callNumberOf(text), undefined, text);
});
