// A pick's and an MCP tool's arguments, checked as the model wrote them (ADR-0027,
// `strict-arguments.ts`): what pi-ai would convert is refused in pi-ai's words.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { narrowedChartSchema } from "@jr2/orchestrator/internal";
import { strictArguments } from "../src/strict-arguments.ts";

const schema = {
  type: "object",
  properties: {
    count: { type: "integer" },
    label: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    ratio: { type: "number" },
    "a/b": { type: "object", properties: { "c~d": { type: "boolean" } } },
  },
  required: ["count"],
};

test("arguments that fit come back as they are, and pi's validation leaves them so", () => {
  const check = strictArguments("t", schema);
  const args = { count: 3, label: "x", tags: ["one"], ratio: 0.5 };
  assert.equal(check(args), args);
  const tool = { name: "t", description: "", parameters: schema } as never;
  assert.deepEqual(
    validateToolArguments(tool, { type: "toolCall", id: "1", name: "t", arguments: args } as never),
    args,
  );
});

test("each value that pi would convert is refused, in pi-ai's own text", () => {
  const check = strictArguments("mcp__jr2__t", schema);
  for (const [args, line] of [
    [{ count: 3.5 }, "  - count: expected integer, got number"],
    [{ count: "3" }, "  - count: expected integer, got string"],
    [{ count: 1, label: null }, "  - label: expected string, got null"],
    [{ count: 1, tags: "one" }, "  - tags: expected array, got string"],
    [{ count: 1, ratio: "0.5" }, "  - ratio: expected number, got string"],
    [{ count: 1, "a/b": { "c~d": "true" } }, "  - a/b.c~d: expected boolean, got string"],
  ] as const) {
    assert.throws(
      () => check(args),
      (err: Error) => {
        assert.ok(err.message.startsWith(`Validation failed for tool "mcp__jr2__t":\n${line}\n`), err.message);
        assert.ok(err.message.endsWith(`\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`), err.message);
        return true;
      },
      JSON.stringify(args),
    );
  }
});

test("empty arguments that pi refuses too go on to pi, which says the parse error of malformed text first", () => {
  // pi-ai makes argument text that does not parse into `{}` with `argumentsError`, and
  // `prepareArguments` sees only the `{}`. pi's validation says that error, with the text.
  const check = strictArguments("mcp__jr2__t", schema);
  const empty = {};
  assert.equal(check(empty), empty);
  const tool = { name: "mcp__jr2__t", description: "", parameters: schema } as never;
  const call = (extra: object) => ({ type: "toolCall", id: "1", name: "mcp__jr2__t", arguments: empty, ...extra });
  assert.throws(
    () =>
      validateToolArguments(
        tool,
        call({ argumentsError: 'Unexpected end\n\nReceived arguments:\n{"count":' }) as never,
      ),
    (err: Error) =>
      err.message === 'Invalid arguments for tool "mcp__jr2__t": Unexpected end\n\nReceived arguments:\n{"count":',
  );
  // Empty text, which parses to `{}` with no error: pi names the missing field.
  assert.throws(
    () => validateToolArguments(tool, call({}) as never),
    (err: Error) => err.message.startsWith('Validation failed for tool "mcp__jr2__t":\n  - count: missing\n'),
  );
});

test("empty arguments that fit pass, and a value that is no plain {} is checked", () => {
  const none = strictArguments("t", { type: "object", properties: { a: { type: "string" } } });
  const empty = {};
  assert.equal(none(empty), empty);
  // An object that is not a plain `{}` is checked as any other value.
  assert.throws(() => strictArguments("t", schema)([]), /Validation failed/);
});

test("the refusal matches pi-ai's for a value that pi refuses too", () => {
  // A value no coercion fixes: pi-ai's text and jr2's are the same bytes.
  const args = { count: { n: 1 } };
  const tool = { name: "t", description: "", parameters: schema } as never;
  let pi = "";
  try {
    validateToolArguments(tool, { type: "toolCall", id: "1", name: "t", arguments: args } as never);
  } catch (err) {
    pi = (err as Error).message;
  }
  assert.throws(
    () => strictArguments("t", schema)(args),
    (err: Error) => err.message === pi && pi !== "",
  );
});

test("a $ref that names nothing rejects only a value at its place, as pi-ai's does", () => {
  const check = strictArguments("t", {
    type: "object",
    properties: { a: { type: "string" }, b: { $ref: "#/$defs/missing" } },
  });
  assert.deepEqual(check({ a: "x" }), { a: "x" });
  assert.throws(() => check({ b: 1 }), /unresolved reference/);
});

test("a Chart pick: a key that the narrowed grammar passes to the door, or refuses with a line of its own, passes the argument check (ADR-0070)", () => {
  // The pick's parameters as the surface serves them: the grammar narrowed to a body that lends one
  // Agent and allows no model (the `chart-refusal` claim's body).
  const grammar = narrowedChartSchema({
    lends: { agents: ["summarizer"] },
    allows: { models: [], workspace: [] },
    ceilings: { turns: 4, wallClock: "5m", transitions: 200, fanOut: 2, size: 65536 },
  });
  const { $defs, $schema: _schema, ...chartField } = grammar as { $defs: unknown; $schema?: unknown };
  const input = { type: "object", properties: { chart: chartField }, required: ["chart"], $defs };
  const check = strictArguments("mcp__jr2__run_chart", input);
  const chart = {
    events: { finished: { input: { type: "object" } } },
    initial: "work",
    states: {
      work: { invoke: { src: "summarizer", input: { prompt: "p" }, onDone: "done" }, on: { finished: "done" } },
      done: { type: "final", output: "{{context.x}}" },
    },
  };
  // `agents`, a state `output`, and an `onDone` where nothing settles: the Orchestrator's grammar
  // or its door refuses each with its own line; the argument check does not hide it.
  const args = { chart: { ...chart, agents: { linter: { model: "m", instructions: "i" } } } };
  assert.equal(check(args), args);
  // The objects that pass those keys are open in the JSON Schema, so any other key on them passes
  // here too: the Chart root, a state, and an invoke where nothing settles. The grammar refuses it
  // at the pick's delivery.
  const unknownThere = {
    chart: {
      ...chart,
      foo: 1,
      states: {
        ...chart.states,
        work: { ...chart.states.work, onDone: "done", invoke: { ...chart.states.work.invoke, bar: 1 } },
      },
    },
  };
  assert.equal(check(unknownThere), unknownThere);
  // A key on any other object of the grammar is still refused here, at its path.
  const loose = {
    chart: {
      ...chart,
      states: { ...chart.states, work: { ...chart.states.work, on: { finished: { target: "done", why: "x" } } } },
    },
  };
  assert.throws(() => check(loose), /chart\.states\.work\.on\.finished/);
  // A Chart sent as a string of JSON text is refused as it was: no value is converted (ADR-0027).
  assert.throws(() => check({ chart: JSON.stringify(chart) }), /- chart: expected object, got string/);
});
