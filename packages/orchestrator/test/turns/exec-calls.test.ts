// The calls of an exec (ADR-0067, ADR-0090), which `@jr2/agent-protocol` defines, and the calls of a pinned Script
// at the Effector have one form, so `$` has one meaning in a Sandbox and in a Command pod. This test reads the
// examples of the first with the shapes of the second.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_EXEC_CALLS,
  MAX_EXEC_HEAD_BYTES,
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_PATH_BYTES,
  MAX_EXEC_PROGRAMS,
  type ExecAnswer,
  type ExecCall,
  type ExecCallState,
} from "@jr2/agent-protocol/wire";
import {
  MAX_PROGRAM_OUTPUT_BYTES,
  MAX_PROGRAMS_AT_ONCE,
  MAX_SCRIPT_CALLS,
  MAX_SCRIPT_HEAD_BYTES,
  MAX_SCRIPT_PATH_BYTES,
  ScriptCallShape,
  ScriptCallStateShape,
  type ScriptAnswer,
  type ScriptCall,
  type ScriptCallState,
} from "../../src/effects/effector-wire.ts";

type Head = Record<string, unknown>;
const examples = JSON.parse(
  readFileSync(new URL("../../../agent-protocol/testdata/exec-calls.json", import.meta.url), "utf8"),
) as {
  requests: Record<string, Head>;
  answers: Record<string, Head>;
  reject: { requests: Record<string, Head>; answers: Record<string, Head> };
};

// The compiler holds the two definitions equal: each value of the one is a value of the other.
const both = {
  call: (c: ScriptCall): ExecCall => c,
  back: (c: ExecCall & { worktree?: never }): ScriptCall => c,
  answer: (a: ScriptAnswer): ExecAnswer => a,
  answerBack: (a: ExecAnswer): ScriptAnswer => a,
  state: (s: ScriptCallState): ExecCallState => s,
  stateBack: (s: ExecCallState): ScriptCallState => s,
};
void both;

/** `worktree`, the one field more of an exec: absolute, beneath `/work`, with no empty part, `.` or `..`. */
const goodPlace = (worktree: unknown): boolean =>
  worktree === undefined ||
  (typeof worktree === "string" && /^\/work(?:\/(?!\.{1,2}(?:\/|$))[^/\0]+)+$/.test(worktree));

const accepts = ({ worktree, ...head }: Head): boolean =>
  goodPlace(worktree) && ScriptCallShape.safeParse(head).success;

test("each request of an exec is a call of a pinned Script with a `worktree`, and each reject is refused", () => {
  for (const [name, head] of Object.entries(examples.requests)) assert.ok(accepts(head), name);
  for (const [name, head] of Object.entries(examples.reject.requests)) assert.ok(!accepts(head), name);
});

test("each answer of an exec is an answer of a pinned Script's call, and each reject is refused", () => {
  for (const [name, head] of Object.entries(examples.answers)) {
    assert.deepEqual(ScriptCallStateShape.parse(head), head, name);
  }
  for (const [name, head] of Object.entries(examples.reject.answers)) {
    assert.ok(!ScriptCallStateShape.safeParse(head).success, name);
  }
});

test("the bounds are equal", () => {
  assert.deepEqual(
    [MAX_EXEC_HEAD_BYTES, MAX_EXEC_OUTPUT_BYTES, MAX_EXEC_PROGRAMS, MAX_EXEC_CALLS, MAX_EXEC_PATH_BYTES],
    [MAX_SCRIPT_HEAD_BYTES, MAX_PROGRAM_OUTPUT_BYTES, MAX_PROGRAMS_AT_ONCE, MAX_SCRIPT_CALLS, MAX_SCRIPT_PATH_BYTES],
  );
});
