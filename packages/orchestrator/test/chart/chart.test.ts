// The Chart door (ADR-0070): the grammar, the eight rules in their order, the references and the
// hash. Socket-free: the door's last check compiles the Chart once, and no actor runs here. Each
// refusal test writes a Chart that trips one rule and nothing else, and reads the one line the door
// reports.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { createMachine, type UnknownActorLogic } from "xstate";
import {
  admitChart,
  CHART_BRIEFING,
  chartBriefingOf,
  chartDigest,
  chartHash,
  chartTextHash,
  ChartRefusal,
  chartSchema,
  chartSchemaFor,
  isChartSchema,
  narrowedChartSchema,
  type AdmitOptions,
  type ParsedChart,
} from "../../src/chart/chart.ts";
import {
  GENERIC_ACTIONS,
  attachLent,
  declarationFaults,
  isOpenBody,
  lentOf,
  MAX_CHART_SIZE,
  openBodyDeclarationOf,
  type LentParts,
  type OpenBodyDeclaration,
} from "../../src/authoring/open-body.ts";
import { referencesOf, resolveReferences } from "../../src/chart/references.ts";
import { endable, toml } from "../_toml.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { gate } from "../../src/authoring/gate.ts";
import { arg } from "../../src/effects/effect.ts";
import type { ExecPortFactory } from "../../src/turns/exec-port.ts";
import { command, commandWith } from "../../src/effects/command-effect.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import { http } from "../../src/effects/http-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { script } from "../../src/effects/script-effect.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { worktree } from "../../src/effects/worktree.ts";
import { parse } from "smol-toml";
import { openBody } from "../../src/chart/open-body-actor.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";

const noPort: ExecPortFactory = () => {
  throw new Error("no exec in a door test");
};

const decl: OpenBodyDeclaration = {
  lends: {
    agents: ["coder"],
    effects: ["tests"],
    machines: ["sub"],
    guards: ["underLimit"],
    actions: ["notify"],
    delays: ["cooldown"],
    gate: true,
  },
  allows: { models: ["stub/model"], workspace: ["none", "write"] },
  ceilings: { turns: 6, wallClock: "10m", transitions: 500, fanOut: 2, size: 65536 },
};

const agentSlot = agent({ model: "stub/model", instructions: "You code." }) as unknown as UnknownActorLogic;
const lent: LentParts = {
  actors: {
    coder: agentSlot,
    tests: commandWith(noPort, ["npm", "test", "--", arg("filter")]) as unknown as UnknownActorLogic,
    sub: createMachine({ id: "sub", initial: "x", states: { x: { type: "final" } } }) as unknown as UnknownActorLogic,
  },
  guards: { underLimit: () => true },
  actions: { notify: () => {} },
  delays: { cooldown: 1000 },
};

/** The review-loop fixture: a hand-written TOML file, with comments. */
const fixture = readFileSync(new URL("../fixtures/charts/review-loop.chart.toml", import.meta.url), "utf8");

/** The smallest Chart: one final state. */
const base = (): Record<string, unknown> => ({ initial: "a", states: { a: { type: "final" } } });

/** The door's report for a Chart: an object is written as its TOML text first; a string is the
 * text itself. */
function report(text: unknown, options?: AdmitOptions, d: OpenBodyDeclaration = decl, l: LentParts = lent): string[] {
  try {
    admitChart(toml(text), d, l, options);
  } catch (err) {
    assert.ok(err instanceof ChartRefusal, `not a ChartRefusal: ${(err as Error).message}`);
    return err.report;
  }
  return [];
}

/** The Chart trips exactly one line, and that line says `expected`. */
function refusedOnce(text: unknown, expected: RegExp, options?: AdmitOptions, d?: OpenBodyDeclaration, l?: LentParts) {
  const lines = report(text, options, d, l);
  assert.equal(lines.length, 1, `expected one line, got:\n${lines.join("\n")}`);
  assert.match(lines[0]!, expected);
}

const admits = (text: unknown, options?: AdmitOptions) => assert.deepEqual(report(text, options), []);

/** An event with no payload, for the pick that ends an Agent's Turn. */
const DONE = { done: { input: { type: "object", properties: {} } } };

// --- A Chart that admits -------------------------------------------------------------------------

test("the door refuses a lent Effect's onDone with no unguarded last arm, and admits one with it", () => {
  const chart = (onDone: unknown) => ({
    initial: "testing",
    states: {
      testing: { invoke: { src: "tests", input: { filter: "unit" }, onDone } },
      passed: { type: "final" },
      red: { type: "final" },
    },
  });
  refusedOnce(
    chart([{ guard: "underLimit", target: "passed" }]),
    /^\(chart\): state "[^"]*\.testing" \(Effect "tests"\) has an onDone with no unguarded last arm — .*\(ADR-0075\)$/,
  );
  admits(chart([{ guard: "underLimit", target: "passed" }, { target: "red" }]));
});

test("the review-loop fixture admits, with its events, its minted Agent, hash and size", () => {
  const admitted = admitChart(fixture, decl, lent, { inputKeys: ["task", "endpoint"] });
  assert.deepEqual(
    admitted.events.map((e) => e.name),
    ["submit", "approve", "revise"],
  );
  const revise = admitted.events.find((e) => e.name === "revise")!;
  assert.equal(revise.semantics, "ack");
  assert.equal(revise.input.safeParse({ notes: "add a test" }).success, true);
  assert.equal(revise.input.safeParse({}).success, false);
  assert.deepEqual(Object.keys(admitted.agents), ["reviewer"]);
  assert.equal(admitted.agents.reviewer!.model, "stub/model");
  assert.equal(admitted.hash, chartTextHash(fixture));
  assert.match(admitted.hash, /^[0-9a-f]{12}$/);
  // The text as given, comments and all; its size is the text's bytes.
  assert.equal(admitted.text, fixture);
  assert.equal(admitted.size, Buffer.byteLength(fixture, "utf8"));
  assert.equal(admitted.chart.initial, "draft");
});

test("the smallest Chart admits", () => admits(base()));

// --- 1. Size -----------------------------------------------------------------------------------

test("1. a text over the size ceiling is refused with its size", () => {
  const big = { ...base(), context: { blob: "x".repeat(200) } };
  refusedOnce(big, /^\(chart\): the text is \d+ bytes; this Open body's ceiling is 100$/, undefined, {
    ...decl,
    ceilings: { ...decl.ceilings, size: 100 },
  });
});

test("1. more than 200 states is refused", () => {
  const states: Record<string, unknown> = {};
  for (let i = 0; i < 201; i++) states[`s${i}`] = { type: "final" };
  refusedOnce({ initial: "s0", states }, /^states: the Chart has 201 states; at most 200$/);
});

test("1. nesting deeper than 8 is refused; exactly 8 admits", () => {
  const nested = (depth: number) => {
    let state: Record<string, unknown> = { type: "final" };
    for (let i = 1; i < depth; i++) state = { initial: "n", states: { n: state } };
    return endable({ initial: "n", states: { n: state } });
  };
  refusedOnce(nested(9), /^states: the Chart nests states 9 deep; at most 8$/);
  admits(nested(8));
});

test("1. a text of exactly the size ceiling admits, and one byte more is refused", () => {
  const sized = (n: number) => toml({ ...base(), context: { blob: "x".repeat(n) } });
  const ceiling = Buffer.byteLength(sized(100), "utf8");
  const d = { ...decl, ceilings: { ...decl.ceilings, size: ceiling } };
  assert.deepEqual(report(sized(100), undefined, d), []);
  assert.equal(report(sized(101), undefined, d).length, 1);
});

test("1. data nested deeper than 64 is a report line, never a stack overflow", () => {
  let deep: unknown = 1;
  for (let i = 0; i < 200; i++) deep = [deep];
  const text = { ...base(), context: { deep } };
  refusedOnce(text, /^context\.deep(\.0)+: the text nests deeper than 64 objects and lists here$/);
  let ok: unknown = 1;
  for (let i = 0; i < 60; i++) ok = [ok];
  admits({ ...base(), context: { ok } });
});

test("1. a key that reaches the prototype is refused anywhere, never dropped", () => {
  const text = JSON.parse(
    '{"initial":"a","context":{"__proto__":{"x":1}},"states":{"a":{"type":"final"},"__proto__":{"type":"final"}}}',
  );
  const lines = report(text);
  assert.deepEqual(lines.sort(), [
    'context.__proto__: a key named "__proto__" is refused anywhere in a Chart',
    'states.__proto__: a key named "__proto__" is refused anywhere in a Chart',
  ]);
  refusedOnce(
    { ...base(), agents: { constructor: { model: "stub/model", instructions: "x" } } },
    /^agents\.constructor: a key named "constructor" is refused anywhere in a Chart$/,
  );
});

// --- 2. Grammar --------------------------------------------------------------------------------

test("2. a key outside the grammar is refused at its path", () => {
  refusedOnce(
    { ...base(), states: { a: { type: "final", script: "rm -rf /" } } },
    /^states\.a\.script: this key is not in the Chart grammar here$/,
  );
});

test("2. a Chart cannot mint an Agent with a guest harness: the grammar has no such field (ADR-0070, ADR-0086)", () => {
  refusedOnce(
    { ...base(), agents: { x: { model: "stub/model", instructions: "x", guestHarness: "claude-code" } } },
    /^agents\.x\.guestHarness: this key is not in the Chart grammar here$/,
  );
});

test("2. an expression in a placeholder fails the grammar", () => {
  refusedOnce({ ...base(), output: "{{context.round + 1}}" }, /^output: "context\.round \+ 1" is not a reference/);
});

test("2. a reference outside the three roots fails the grammar", () => {
  refusedOnce(
    { ...base(), output: { $ref: "process.env.HOME" } },
    /^output\.\$ref: "process\.env\.HOME" is not a reference: it starts at context, event or input/,
  );
});

test("2. a path that walks the prototype fails the grammar", () => {
  refusedOnce({ ...base(), output: "{{context.__proto__.x}}" }, /^output: "context\.__proto__\.x" is not a reference/);
});

test("2. the initial context is plain data: a `{{` or a `$ref` in it admits and is never resolved", () => {
  admits({ ...base(), context: { notes: "{{input.task}}", schema: { $ref: "#/defs/x" } } });
});

test("2. a state key with a dot is refused", () => {
  refusedOnce(
    { initial: "a.b", states: { "a.b": { type: "final" } } },
    /^states\.a\.b: the key is refused: a state key is letters/,
  );
});

test("2. a union reports the arm the value came closest to", () => {
  refusedOnce(
    { ...base(), states: { a: { on: { go: { target: 3 } } } } },
    /^states\.a\.on\.go\.target: expected string or array, found number$/,
  );
  refusedOnce(
    { ...base(), states: { a: { type: "final", entry: [{ type: "increment", path: "round", by: "one" }] } } },
    /^states\.a\.entry\.0\.by: .*expected number/,
  );
});

// --- 3. Names ----------------------------------------------------------------------------------

test("3. an un-lent src is refused, naming the lent set and the minted Agents", () => {
  refusedOnce(
    { initial: "a", states: { a: { invoke: { src: "linter", onDone: "b" } }, b: { type: "final" } } },
    /^states\.a\.invoke\.src: "linter" is not a lent actor or an Agent of this Chart; lent: coder \(Agent\), tests \(Effect\), sub \(Machine\); kit: gate; minted: none$/,
  );
});

test("3. a lent name the Chart wrapper no longer has is refused", () => {
  const { coder: _dropped, ...actors } = lent.actors;
  refusedOnce(
    {
      events: DONE,
      initial: "a",
      states: { a: { invoke: { src: "coder", input: { prompt: "go" } }, on: { done: "b" } }, b: { type: "final" } },
    },
    /^states\.a\.invoke\.src: "coder" is lent by the Open body, but the Chart wrapper has no actor slot "coder" now/,
    undefined,
    decl,
    { ...lent, actors },
  );
});

test("3. a guard that is not lent is refused", () => {
  refusedOnce(
    { initial: "a", states: { a: { always: { target: "b", guard: "isReady" } }, b: { type: "final" } } },
    /^states\.a\.always\.guard: "isReady" is not a lent guard; lent guards: underLimit \(and jr2\.sentBy with params \{ id \}, jr2\.failure, jr2\.ready and jr2\.returned\)$/,
  );
});

test("3. an action that is neither generic nor lent is refused", () => {
  refusedOnce(
    { ...base(), states: { a: { type: "final", entry: [{ type: "deploy" }] } } },
    /^states\.a\.entry\.0\.type: "deploy" is not a generic or a lent action; generic: set, append, increment, clear; lent: notify$/,
  );
});

test("3. a delay that is not lent is refused; an integer delay admits", () => {
  refusedOnce(
    { initial: "a", states: { a: { after: { soon: "b" } }, b: { type: "final" } } },
    /^states\.a\.after\.soon: "soon" is not a lent delay or an integer of ms; lent delays: cooldown$/,
  );
  admits({ initial: "a", states: { a: { after: { "500": "b", cooldown: "b" } }, b: { type: "final" } } });
});

test("3. the wildcard is refused", () => {
  refusedOnce(
    { initial: "a", states: { a: { on: { "*": "b" } }, b: { type: "final" } } },
    /^states\.a\.on\.\*: "\*" is refused/,
  );
});

test("3. an xstate.done.actor or xstate.error.actor key is refused for onDone and onError", () => {
  refusedOnce(
    { initial: "a", states: { a: { on: { "xstate.done.actor.x": "b" } }, b: { type: "final" } } },
    /^states\.a\.on\.xstate\.done\.actor\.x: .* write the invoke's `onDone` or `onError`$/,
  );
  refusedOnce(
    { initial: "a", states: { a: { on: { "xstate.error.actor.x": "b" } }, b: { type: "final" } } },
    /^states\.a\.on\.xstate\.error\.actor\.x: .* write the invoke's `onDone` or `onError`$/,
  );
});

test("3. an integer delay above what a timer holds, or above the wall clock, is refused", () => {
  const after = (key: string) => ({ initial: "a", states: { a: { after: { [key]: "b" } }, b: { type: "final" } } });
  refusedOnce(after("3000000000"), /^states\.a\.after\.3000000000: 3000000000 ms is more than a timer holds/);
  refusedOnce(after("99999999999999999999999"), /is more than a timer holds/);
  // The wall clock is 10m: 600000 ms.
  refusedOnce(
    after("600001"),
    /^states\.a\.after\.600001: 600001 ms is more than this Open body's wallClock ceiling \(10m\)/,
  );
  admits(after("600000"));
});

test("3. a sentBy names a party the Chart invokes, as a literal", () => {
  const chart = (id: string) => ({
    events: DONE,
    initial: "a",
    states: {
      a: {
        invoke: { src: "coder", input: { prompt: "go" } },
        on: { done: { target: "b", guard: { type: "jr2.sentBy", params: { id } } } },
      },
      b: { type: "final" },
    },
  });
  admits(chart("coder"));
  refusedOnce(
    chart("nobody"),
    /^states\.a\.on\.done\.guard\.params\.id: sentBy\("nobody"\) names no party of this Chart; Agents it invokes: coder; Gate invoke ids: none$/,
  );
  refusedOnce(chart("{{event.notes}}"), /^states\.a\.on\.done\.guard\.params\.id: a sentBy id is a literal party name/);
  // An unnamed Gate's id is its state's key path, as jr2Setup names it.
  admits({
    events: DONE,
    initial: "a",
    states: {
      a: {
        initial: "w",
        states: {
          w: {
            invoke: { src: "gate" },
            on: { done: { target: "#g.b", guard: { type: "jr2.sentBy", params: { id: "a.w" } } } },
          },
        },
      },
      b: { type: "final" },
    },
    id: "g",
  });
});

test("3. a dotted name that is not a mechanism event is refused; agent.fault admits", () => {
  refusedOnce(
    { initial: "a", states: { a: { on: { "jr2.secret": "b" } }, b: { type: "final" } } },
    /^states\.a\.on\.jr2\.secret: "jr2\.secret" is not an event a Chart may handle \(a dotted name is the kit's\); mechanism events: agent\.fault, workspace\.lost; a pick is a Chart event/,
  );
  admits({
    initial: "a",
    states: {
      a: { on: { "agent.fault": { target: "b", actions: [{ type: "set", path: "why", from: "{{event.reason}}" }] } } },
      b: { type: "final" },
    },
  });
});

// --- 4. Events ---------------------------------------------------------------------------------

const objectSchema = { type: "object", properties: {} };

test("4. a handled name no event declares is refused", () => {
  refusedOnce(
    { initial: "a", states: { a: { on: { approve: "b" } }, b: { type: "final" } } },
    /^states\.a\.on\.approve: event "approve" is not declared in the Chart's `events`; declared: none; a state handles only the events the Chart declares: add `events\.approve`/,
  );
});

test("4. a declared event no state handles is refused", () => {
  refusedOnce(
    { ...base(), events: { approve: { input: objectSchema } } },
    /^events\.approve: no state handles "approve"/,
  );
});

const handlingGo = (input: Record<string, unknown>) => ({
  events: { go: { input } },
  initial: "a",
  states: { a: { on: { go: "b" } }, b: { type: "final" } },
});

test("4. an event input zod cannot read is refused", () => {
  refusedOnce(
    handlingGo({ type: "object", properties: { a: { type: "nonsense" } } }),
    /^events\.go\.input: .*nonsense/,
  );
});

test("4. a payload keyword whose cost the door cannot bound is refused by name, with its path", () => {
  // `pattern` would put a backtracking regex in the Orchestrator's delivery check.
  refusedOnce(
    handlingGo({ type: "object", properties: { notes: { type: "string", pattern: "^(a+)+$" } } }),
    /^events\.go\.input\.properties\.notes\.pattern: "pattern" is not a keyword a Chart event's payload may use/,
  );
  for (const keyword of ["$ref", "allOf", "anyOf", "oneOf", "not", "if", "patternProperties", "dependentSchemas"]) {
    const lines = report(handlingGo({ type: "object", properties: { a: { [keyword]: {} } } }));
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.ok(
      lines[0]!.startsWith(`events.go.input.properties.a.${keyword}: "${keyword}" is not a keyword`),
      lines[0]!,
    );
  }
  refusedOnce(
    handlingGo({ type: "object", properties: { a: { type: "array", items: [{ type: "string" }] } } }),
    /^events\.go\.input\.properties\.a\.items: `items` is one schema, not a list$/,
  );
  admits(
    handlingGo({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      title: "go",
      properties: {
        n: { type: "integer", minimum: 0, maximum: 9 },
        s: { type: "string", minLength: 1, maxLength: 9, enum: ["a", "b"] },
        l: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
      },
      required: ["n"],
      additionalProperties: false,
    }),
  );
});

test("4. an event input that declares `type` is refused: the payload never names the event", () => {
  refusedOnce(
    handlingGo({ type: "object", properties: { type: { type: "string" } } }),
    /^events\.go\.input\.properties\.type: a payload field named `type` is refused/,
  );
});

test("4. an event input that declares `sender` is refused", () => {
  refusedOnce(
    {
      events: { go: { input: { type: "object", properties: { sender: { type: "string" } } } } },
      initial: "a",
      states: { a: { on: { go: "b" } }, b: { type: "final" } },
    },
    /^events\.go\.input: "go" declares `sender` in its input/,
  );
});

// --- 5. Minted Agents --------------------------------------------------------------------------

const minted = (agent: Record<string, unknown>, slot = "tester") => ({
  agents: { [slot]: { instructions: "You test.", ...agent } },
  events: DONE,
  initial: "a",
  states: { a: { invoke: { src: slot, input: { prompt: "test it" } }, on: { done: "b" } }, b: { type: "final" } },
});

test("5. a minted model the Open body does not allow is refused", () => {
  refusedOnce(
    minted({ model: "anthropic/claude-opus-4", workspace: "none" }),
    /^agents\.tester\.model: "anthropic\/claude-opus-4" is not a model this Open body allows; allowed: stub\/model$/,
  );
});

test("5. a minted Workspace access the Open body does not allow is refused, the default included", () => {
  refusedOnce(
    minted({ model: "stub/model", workspace: "read" }),
    /^agents\.tester\.workspace: "read" is not a Workspace access this Open body allows; allowed: none, write$/,
  );
  refusedOnce(
    minted({ model: "stub/model" }),
    /^agents\.tester\.workspace: "write" \(the default\) is not .*allowed: none$/,
    undefined,
    { ...decl, allows: { models: ["stub/model"], workspace: ["none"] } },
  );
});

test("5. a minted slot that shadows a lent name is refused", () => {
  refusedOnce(minted({ model: "stub/model" }, "coder"), /^agents\.coder: "coder" is a lent name/);
});

// --- 6. Structure ------------------------------------------------------------------------------

test("6. a root initial that names no state is refused", () => {
  refusedOnce(
    { initial: "start", states: { a: { type: "final" } } },
    /^initial: "start" is not a state here; states: a$/,
  );
});

test("6. a compound state with no initial is refused", () => {
  refusedOnce(
    { initial: "a", states: { a: { states: { x: { type: "final" } } } } },
    /^states\.a\.initial: a compound state names its initial child; states: x$/,
  );
});

test("6. a target that resolves to no state is refused", () => {
  refusedOnce(
    { initial: "a", states: { a: { always: "nowhere" }, b: { type: "final" } } },
    /^states\.a\.always: target "nowhere" resolves to no state; siblings: a, b$/,
  );
});

test("6. a # target needs the Chart's id, and names it", () => {
  const chart = {
    initial: "a",
    states: { a: { initial: "x", states: { x: { always: "#loop.b" } } }, b: { type: "final" } },
  };
  refusedOnce(chart, /^states\.a\.states\.x\.always: "#loop\.b" is a `#` target, which needs the Chart's `id`/);
  refusedOnce({ ...chart, id: "other" }, /names "#loop"; this Chart's id is "other"$/);
  admits({ ...chart, id: "loop" });
});

test("6. a .child target and a sibling path resolve", () => {
  admits(
    endable({
      initial: "a",
      states: {
        a: { initial: "x", states: { x: {}, y: { type: "final" } }, on: { "agent.fault": ".y" } },
        b: { always: "a.y" },
      },
    }),
  );
});

test("6. a final state has no invoke", () => {
  refusedOnce(
    { initial: "a", states: { a: { type: "final", invoke: { src: "sub" } } } },
    /^states\.a\.invoke: a final state has no `invoke`$/,
  );
});

test("6. a state has no `output`: the door's line says that the Chart's `output` is at its root, in one report with each other fault", () => {
  const where =
    "a state has no `output`; write the Chart's `output` at its root, beside `states`: it is resolved from `context` when the Chart reaches a final state";
  for (const chart of [
    { initial: "a", states: { a: { type: "final", output: 1 } } },
    { initial: "a", output: 2, states: { a: { type: "final", output: 1 } } },
  ]) {
    assert.deepEqual(report(chart), [`states.a.output: ${where}`]);
  }
  assert.deepEqual(
    report(endable({ initial: "a", states: { a: { initial: "x", states: { x: { type: "final", output: 1 } } } } })),
    [`states.a.states.x.output: ${where}`],
  );
  // The grammar checks a state's `output` as a value and passes it on, so the door's other lines
  // come in the same report: here an actor that the body does not lend.
  const lines = report({
    events: DONE,
    initial: "a",
    states: {
      a: { invoke: { src: "linter", input: { prompt: "p" } }, on: { done: "b" } },
      b: { type: "final", output: "{{context.r}}" },
    },
  });
  assert.ok(lines.includes(`states.b.output: ${where}`), lines.join("\n"));
  assert.ok(
    lines.some((l) => l.startsWith('states.a.invoke.src: "linter"')),
    lines.join("\n"),
  );
  // A value that is not a reference is still the grammar's fault.
  refusedOnce(
    { initial: "a", states: { a: { type: "final", output: "{{context.a + 1}}" } } },
    /^states\.a\.output: "context\.a \+ 1" is not a reference/,
  );
  admits({ initial: "a", output: 1, states: { a: { type: "final" } } });
});

test("2. a key outside the grammar is refused with the plain line wherever it is, also under an event named `states`", () => {
  refusedOnce(
    {
      events: { states: { input: { type: "object" } } },
      initial: "a",
      states: { a: { on: { states: [{ target: "b", output: 1 }] } }, b: { type: "final" } },
    },
    /^states\.a\.on\.states\.0\.output: this key is not in the Chart grammar here$/,
  );
});

test("6. an Agent's invoke takes no onDone: its Turn never settles", () => {
  refusedOnce(
    {
      events: DONE,
      initial: "a",
      states: {
        a: { invoke: { src: "coder", input: { prompt: "go" }, onDone: "b" }, on: { done: "b" } },
        b: { type: "final" },
      },
    },
    /^states\.a\.invoke\.onDone: an Agent's Turn never settles, so this never runs/,
  );
});

test("6. an Agent's state that nothing can leave (its Menu is empty) is refused", () => {
  refusedOnce(
    { initial: "a", states: { a: { invoke: { src: "coder", input: { prompt: "go" } } }, b: { type: "final" } } },
    /^states\.a: nothing ends Agent "coder"'s Turn: no state at, above or below it handles a Chart event \(its Menu is empty\)/,
  );
  // A mode below it, a handler above it, or an `after` ends it.
  admits({
    events: DONE,
    initial: "a",
    states: {
      a: { invoke: { src: "coder", input: { prompt: "go" } }, initial: "m", states: { m: { on: { done: "#c.b" } } } },
      b: { type: "final" },
    },
    id: "c",
  });
  admits({
    initial: "a",
    states: { a: { invoke: { src: "coder", input: { prompt: "go" } }, after: { "1000": "b" } }, b: { type: "final" } },
  });
});

test("6. a parallel state at or below an Agent's state is refused, with its path", () => {
  refusedOnce(
    {
      events: DONE,
      initial: "a",
      states: {
        a: {
          invoke: { src: "coder", input: { prompt: "go" } },
          on: { done: "b" },
          initial: "p",
          states: { p: { type: "parallel", states: { l: {}, r: {} } } },
        },
        b: { type: "final" },
      },
    },
    /^states\.a\.states\.p: a parallel state at or below Agent "coder"'s state \(states\.a\) is refused/,
  );
});

test("6. one Agent invoked by two states that can be active together is refused, with both paths (ADR-0015)", () => {
  const turn = (target: string) => ({ invoke: { src: "coder", input: { prompt: "go" } }, on: { done: target } });
  // Two parallel regions.
  refusedOnce(
    endable({
      events: DONE,
      id: "c",
      initial: "p",
      states: {
        p: {
          type: "parallel",
          states: {
            l: { initial: "t", states: { t: turn("#c.p.l.d"), d: { type: "final" } } },
            r: { initial: "t", states: { t: turn("#c.p.r.d"), d: { type: "final" } } },
          },
        },
      },
    }),
    /^states\.p\.states\.l\.states\.t, states\.p\.states\.r\.states\.t: Agent "coder" would run two Turns at once: these states invoke it and can be active together .*: invoke another Agent in one of them$/,
  );
  // One inside the other.
  refusedOnce(
    {
      events: DONE,
      id: "c",
      initial: "a",
      states: { a: { ...turn("#c.b"), initial: "i", states: { i: turn("#c.b") } }, b: { type: "final" } },
    },
    /^states\.a, states\.a\.states\.i: Agent "coder" would run two Turns at once/,
  );
  // One after the other is one Agent's two Turns.
  admits({
    events: DONE,
    id: "c",
    initial: "a",
    states: { a: turn("#c.b"), b: { ...turn("#c.d") }, d: { type: "final" } },
  });
});

test("6. jr2Setup's load warnings are refusals for a Chart: an unentered mode", () => {
  refusedOnce(
    {
      events: { ...DONE, stay: { input: { type: "object", properties: {} } } },
      id: "c",
      initial: "a",
      states: {
        a: {
          invoke: { src: "coder", input: { prompt: "go" } },
          initial: "x",
          states: { x: { on: { done: "#c.b" } }, y: { on: { stay: "x" } } },
        },
        b: { type: "final" },
      },
    },
    /^\(chart\): mode "c\.a\.y" of Agent "coder"'s state "c\.a" — nothing enters it/,
  );
});

test("6. a final state has no on", () => {
  refusedOnce(
    { initial: "a", states: { a: { type: "final", on: { "workspace.lost": "a" } } } },
    /^states\.a\.on: a final state has no `on`$/,
  );
});

test("6. a history state has no children", () => {
  refusedOnce(
    endable({
      initial: "a",
      states: {
        a: { initial: "x", states: { x: { type: "final" }, h: { type: "history", states: { z: { type: "final" } } } } },
      },
    }),
    /^states\.a\.states\.h\.states: a history state has no child states$/,
  );
});

test("6. a parallel state has no initial", () => {
  refusedOnce(
    endable({
      initial: "p",
      states: { p: { type: "parallel", initial: "l", states: { l: { type: "final" }, r: { type: "final" } } } },
    }),
    /^states\.p\.initial: a parallel state has no `initial`$/,
  );
});

test("6. an always cycle with one unguarded edge is refused; the same cycle fully guarded admits", () => {
  const cycle = (guardFirst: boolean) =>
    endable({
      initial: "a",
      states: {
        a: { always: guardFirst ? { target: "b", guard: "underLimit" } : "b" },
        b: { always: { target: "c", guard: "underLimit" } },
        c: { always: { target: "a", guard: { not: "underLimit" } } },
      },
    });
  refusedOnce(
    cycle(false),
    /^states\.a\.always: an `always` cycle \(a -> b -> c -> a\) has an unguarded edge; it would never end/,
  );
  admits(cycle(true));
});

test("6. an always cycle across parallel regions is refused", () => {
  refusedOnce(
    endable({
      id: "c",
      initial: "p",
      states: {
        p: {
          type: "parallel",
          states: {
            L: { initial: "a", states: { a: { always: "b" }, b: {} } },
            R: { initial: "x", states: { x: { always: "#c.p.L.a" }, y: {} } },
          },
        },
      },
    }),
    /an `always` cycle .* has an unguarded edge/,
  );
});

test("6. an always cycle through a history state is refused", () => {
  refusedOnce(
    endable({
      initial: "a",
      states: { a: { initial: "x", states: { x: { always: "y" }, y: { always: "h" }, h: { type: "history" } } } },
    }),
    /an `always` cycle .* has an unguarded edge/,
  );
});

test("6. a region's one-time always step beside another region's guarded loop admits", () => {
  admits(
    endable({
      initial: "p",
      states: {
        p: {
          type: "parallel",
          states: {
            L: {
              initial: "a",
              states: {
                a: { always: { target: "b", guard: "underLimit" } },
                b: { always: { target: "a", guard: "underLimit" } },
              },
            },
            R: { initial: "x", states: { x: { always: "y" }, y: {} } },
          },
        },
      },
    }),
  );
});

test("6. an unguarded targetless always is a cycle of one", () => {
  refusedOnce(
    endable({ initial: "a", states: { a: { always: { actions: [{ type: "increment", path: "n" }] } } } }),
    /^states\.a\.always: an `always` cycle \(a -> a\)/,
  );
});

// --- 7. Dataflow -------------------------------------------------------------------------------

test("7. a context reference is supplied by a set anywhere", () => {
  admits({
    events: { note: { input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } } },
    initial: "a",
    states: {
      a: { on: { note: { target: "b", actions: [{ type: "set", path: "notes", from: "{{event.text}}" }] } } },
      b: { type: "final" },
    },
    output: { notes: "{{context.notes}}" },
  });
});

test("7. an event reference is supplied by the schema of the event the transition handles", () => {
  const chart = (ref: string, required: string[] = ["verdict"]) => ({
    events: {
      decide: {
        input: { type: "object", properties: { verdict: { type: "string" }, why: { type: "string" } }, required },
      },
    },
    initial: "a",
    states: {
      a: { on: { decide: { target: "b", actions: [{ type: "set", path: "v", from: ref }] } } },
      b: { type: "final" },
    },
  });
  admits(chart("{{event.verdict}}"));
  refusedOnce(
    chart("{{event.notes}}"),
    /^states\.a\.on\.decide\.actions\.0\.from: event\.notes is not a field of event "decide"'s input; fields: verdict, why; a pick's fields are at the top of `event`/,
  );
  // A `set` from one optional field alone admits: it writes the field when it is there.
  admits(chart("{{event.why}}"));
  refusedOnce(
    chart("why: {{event.why}}"),
    /event\.why is optional in event "decide"'s input \(not in its `required`\)/,
  );
});

test("7. a context path written only from a field the pick may leave out is refused naming that write, not 'nothing'", () => {
  const chart = (required: string[]) => ({
    initial: "a",
    events: { done: { input: { type: "object", properties: { summary: { type: "string" } }, required } } },
    states: {
      a: {
        invoke: { src: "coder", input: { prompt: "go" } },
        on: { done: { target: "b", actions: [{ type: "set", path: "summary", from: "{{event.summary}}" }] } },
      },
      b: { type: "final" },
    },
    output: "{{context.summary}}",
  });
  admits(chart(["summary"]));
  refusedOnce(
    chart([]),
    /^output: context\.summary is written only by `set` at states\.a\.on\.done\.actions\.0, from `event\.summary`, which the pick may leave out: event\.summary is optional in event "done"'s input \(not in its `required`\).*; a field in the event's `required` is always there$/,
  );
});

test("7. onDone supplies event.output, onError event.error", () => {
  admits({
    initial: "a",
    states: {
      a: {
        invoke: {
          src: "sub",
          onDone: { target: "b", actions: [{ type: "set", path: "result", from: { $ref: "event.output" } }] },
          onError: { target: "b", actions: [{ type: "set", path: "fault", from: "{{event.error}}" }] },
        },
      },
      b: { type: "final" },
    },
    output: "{{context.result}}",
  });
  refusedOnce(
    {
      initial: "a",
      states: {
        a: {
          invoke: {
            src: "sub",
            onDone: { target: "b", actions: [{ type: "set", path: "r", from: "{{event.error}}" }] },
          },
        },
        b: { type: "final" },
      },
    },
    /^states\.a\.invoke\.onDone\.actions\.0\.from: event\.error: an `onDone` transition supplies event\.output, whole/,
  );
});

test("7. a path below what anything supplies is refused", () => {
  const ev = {
    note: {
      input: {
        type: "object",
        properties: {
          text: { type: "string" },
          a: { type: ["object", "null"], properties: { b: { type: "string" } }, required: ["b"] },
          items: { type: "array", items: { type: "string" } },
          two: { type: "array", items: { type: "string" }, minItems: 2 },
          ticket: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        },
        required: ["text", "a", "items", "two", "ticket"],
      },
    },
  };
  const chart = (from: string, writes: unknown[] = []) => ({
    events: ev,
    initial: "a",
    states: {
      a: {
        on: {
          note: {
            target: "b",
            actions: [
              ...writes,
              { type: "set", path: "n", from: "{{event.text}}" },
              { type: "set", path: "t", from: "{{event.ticket}}" },
              { type: "increment", path: "r" },
              { type: "set", path: "out", from },
            ],
          },
        },
      },
      b: { type: "final" },
    },
  });
  for (const [from, line] of [
    ["{{event.text.deep}}", /event\.text\.deep: event "note"'s input has no object with fields here/],
    ["{{event.a.b}}", /event\.a\.b: event "note"'s input has no object with fields here/],
    ["{{event.items.0}}", /event\.items\.0: the list in event "note"'s input may hold fewer than 1 items/],
    ["{{event.two.2}}", /may hold fewer than 3 items \(its minItems is 2\)/],
    ["{{context.n.deep}}", /context\.n\.deep is supplied by nothing/],
    ["{{context.r.x}}", /context\.r\.x is supplied by nothing/],
  ] as const) {
    refusedOnce(chart(from), line);
  }
  admits(chart("{{event.two.1}}"));
  // Below a `set` from one reference, what that reference supplies.
  admits(chart("{{context.t.title}}"));
  refusedOnce(chart("{{context.t.body}}"), /context\.t\.body is supplied by nothing/);
});

test("7. event.output and event.error are read whole; the error is its message", () => {
  const invoke = (onDone: string, onError: string) => ({
    initial: "a",
    states: {
      a: {
        invoke: {
          src: "sub",
          onDone: { target: "b", actions: [{ type: "set", path: "o", from: onDone }] },
          onError: { target: "b", actions: [{ type: "set", path: "e", from: onError }] },
        },
      },
      b: { type: "final" },
    },
  });
  admits(invoke("{{event.output}}", "{{event.error}}"));
  refusedOnce(
    invoke("{{event.output.x}}", "{{event.error}}"),
    /event\.output\.x: an `onDone` transition supplies event\.output, whole/,
  );
  refusedOnce(
    invoke("{{event.output}}", "{{event.error.stack}}"),
    /event\.error\.stack: an `onError` transition supplies event\.error, whole/,
  );
});

test("7. an input key is referenced whole when the door knows only the keys", () => {
  refusedOnce(
    { ...base(), output: "{{input.task.title}}" },
    /input\.task\.title: the door knows the keys of the Chart's input, not what they hold/,
    { inputKeys: ["task"] },
  );
});

test("7. a reference nothing supplies is refused naming it", () => {
  refusedOnce(
    { ...base(), output: "{{context.notes}}" },
    /^output: context\.notes is supplied by nothing: it is not in the initial `context`/,
  );
});

test("7. an event reference where no event is handled is refused", () => {
  refusedOnce(
    {
      initial: "a",
      states: {
        a: { always: { target: "b", actions: [{ type: "set", path: "x", from: "{{event.x}}" }] } },
        b: { type: "final" },
      },
    },
    /^states\.a\.always\.actions\.0\.from: event\.x has no event to read here: an `always` transition handles no event/,
  );
});

test("7. an input reference is checked against the input keys when the door knows them", () => {
  const chart = { ...base(), output: "{{input.repo}}" };
  admits(chart);
  refusedOnce(chart, /^output: input\.repo is not in the Chart's input; input keys: task, endpoint$/, {
    inputKeys: ["task", "endpoint"],
  });
});

// --- 8. Lent input shapes ----------------------------------------------------------------------

/** A Chart whose one state invokes `src`: an Effect or a Machine settles with `onDone`, and an
 * Agent's Turn ends on a pick. */
const invoking = (src: string, input: unknown) =>
  src === "coder"
    ? { events: DONE, initial: "a", states: { a: { invoke: { src, input }, on: { done: "b" } }, b: { type: "final" } } }
    : { initial: "a", states: { a: { invoke: { src, input, onDone: "b" } }, b: { type: "final" } } };

test("8. a lent Effect takes exactly its input keys", () => {
  admits(invoking("tests", { filter: "chart" }));
  refusedOnce(
    invoking("tests", {}),
    /^states\.a\.invoke\.input: the lent Effect "tests" takes filter, and optionally worktree; missing: filter$/,
  );
  refusedOnce(
    invoking("tests", { filter: "x", argv: "rm" }),
    /^states\.a\.invoke\.input: the lent Effect "tests" takes filter, and optionally worktree; not its input: argv$/,
  );
  refusedOnce(
    invoking("tests", { filter: { nested: true } }),
    /^states\.a\.invoke\.input\.filter: an Effect's input slot takes a string or a reference$/,
  );
});

test("8. a lent dispatch with no input schema takes any object, the run's body; one with a schema takes its keys (ADR-0071)", () => {
  const withDispatch: LentParts = {
    ...lent,
    actors: {
      ...lent.actors,
      go: dispatch("intake") as unknown as UnknownActorLogic,
      typed: dispatch("intake", { input: z.object({ ticket: z.string() }) }) as unknown as UnknownActorLogic,
    },
  };
  const lends = { ...decl, lends: { ...decl.lends, effects: ["tests", "go", "typed"] } };
  const lines = (text: unknown) => report(text, undefined, lends, withDispatch);
  assert.deepEqual(lines(invoking("go", { ticket: "x" })), []);
  assert.deepEqual(lines(invoking("go", undefined)), []);
  assert.deepEqual(lines(invoking("typed", { ticket: "x" })), []);
  assert.match(lines(invoking("go", "x")).join("\n"), /the lent dispatch "go" takes an object, the run's body/);
  assert.match(
    lines(invoking("go", { ticket: { nested: true } })).join("\n"),
    /states\.a\.invoke\.input\.ticket: an Effect's input slot takes a string or a reference/,
  );
  assert.match(lines(invoking("typed", {})).join("\n"), /takes ticket; missing: ticket/);
});

test("8. a lent Script and a lent Query take the keys of their schema, each with any value (ADR-0070, ADR-0090)", () => {
  const output = z.object({ ok: z.boolean() });
  const ok = async () => ({ ok: true });
  const uses = { runs: http({ method: "GET", url: "https://example.com", idempotent: true }) };
  const input = z.object({ most: z.number() });
  const withFunctions: LentParts = {
    ...lent,
    actors: {
      ...lent.actors,
      size: script(ok, { output, input }) as unknown as UnknownActorLogic,
      pinned: script(ok, { output, pin: true }) as unknown as UnknownActorLogic,
      ci: query(ok, { output, uses, input }) as unknown as UnknownActorLogic,
      bare: query(ok, { output, uses }) as unknown as UnknownActorLogic,
      loose: query(ok, { output, uses, input: z.record(z.string(), z.string()) }) as unknown as UnknownActorLogic,
    },
  };
  const lends = { ...decl, lends: { ...decl.lends, effects: ["size", "pinned", "ci", "bare", "loose"] } };
  const lines = (text: unknown, options?: AdmitOptions) => report(text, options, lends, withFunctions).join("\n");
  assert.equal(lines(invoking("size", { most: 5 })), "");
  assert.equal(lines(invoking("ci", { most: 5 })), "");
  assert.equal(lines(invoking("ci", { most: { of: [1, 2] } })), "", "the schema reads the value, at the start");
  assert.match(
    lines(invoking("size", {})),
    /the lent Effect "size" takes most, and optionally worktree; missing: most$/,
  );
  assert.match(
    lines(invoking("size", { most: 5, worktree: 1 })),
    /input\.worktree: an Effect's input slot takes a string/,
  );
  assert.match(lines(invoking("size", { most: 5 }), { repoSlots: ["app"] }), /missing: worktree$/);
  assert.equal(lines(invoking("size", { most: 5, worktree: "/work/app/fix" }), { repoSlots: ["app"] }), "");
  assert.match(lines(invoking("pinned", {})), /missing: sha, worktree$/);
  assert.match(lines(invoking("ci", { most: 5, worktree: "/work/app" })), /takes most; not its input: worktree$/);
  assert.equal(lines(invoking("bare", undefined)), "");
  assert.match(lines(invoking("bare", { a: "b" })), /"bare" takes nothing; not its input: a$/);
  assert.match(lines(invoking("loose", { a: "b" })), /not its input: a \(it states no `input` schema with named keys/);
});

/** A body that lends a cut, a command, a Script, a pinned Script and a Query. */
const functionsBody = () => {
  const output = z.object({ ok: z.boolean() });
  const ok = async () => ({ ok: true });
  const uses = { runs: http({ method: "GET", url: "https://example.com", idempotent: true }) };
  const input = z.object({ ref: z.string(), most: z.number().optional(), deep: z.boolean().default(false) });
  const effects = {
    cut: worktree({ expect: "new" }),
    tests: command(["pnpm", "test"]),
    size: script(ok, { output, input }),
    pinned: script(ok, { output, pin: true }),
    ci: query(ok, { output, uses, input }),
  } as unknown as Record<string, UnknownActorLogic>;
  return {
    body: { ...decl, lends: { ...decl.lends, effects: Object.keys(effects) } } as OpenBodyDeclaration,
    parts: { ...lent, actors: { ...lent.actors, ...effects } } as LentParts,
  };
};

test("8. a Chart can leave out a key that the schema of a lent function makes optional, or gives a default (ADR-0070)", () => {
  const { body, parts } = functionsBody();
  const lines = (text: unknown) => report(text, undefined, body, parts);
  for (const src of ["size", "ci"]) {
    assert.deepEqual(lines(invoking(src, { ref: "main" })), []);
    assert.deepEqual(lines(invoking(src, { ref: "main", most: 3, deep: true })), []);
    assert.match(lines(invoking(src, { most: 3 }))[0]!, /takes ref, and optionally most, deep.*; missing: ref$/);
  }
});

test("8. a literal `sha` that is no full commit id is refused, and one in a reference waits for its start", () => {
  const { body, parts } = functionsBody();
  const lines = (sha: unknown) =>
    report(invoking("pinned", { worktree: "/work/app/default", sha }), { inputKeys: ["sha"] }, body, parts);
  assert.deepEqual(lines("a".repeat(40)), []);
  assert.deepEqual(lines("0123456789abcdef".repeat(4)), []);
  assert.deepEqual(lines("{{input.sha}}"), []);
  assert.deepEqual(lines({ $ref: "input.sha" }), []);
  for (const sha of ["main", "HEAD", "", "abc1234", "A".repeat(40), "a".repeat(41), `${"a".repeat(40)}\n`]) {
    assert.deepEqual(lines(sha), [
      `states.a.invoke.input.sha: "${sha}" is not a full commit id; write one: 40 or 64 characters, each 0 to 9 or a to f`,
    ]);
  }
  assert.match(lines(7)[0]!, /input\.sha: an Effect's input slot takes a string or a reference$/);
  assert.ok(lines("x".repeat(5000))[0]!.length < 500);
});

test("8. a lent Script names a Worktree of the Workspace: another path is refused", () => {
  const { body, parts } = functionsBody();
  const lines = (worktree: string, repoSlots = ["app"]) =>
    report(invoking("size", { ref: "main", worktree }), { repoSlots }, body, parts);
  assert.deepEqual(lines("/work/app/default"), []);
  for (const path of ["/etc", "/work/app", "/work/app/fix/..", "/work/app/..", "/work/app/a/b", "../default"]) {
    assert.deepEqual(lines(path), [
      `states.a.invoke.input.worktree: "${path}" is not a Worktree path: /work/<slot>/<name>`,
    ]);
  }
  assert.deepEqual(lines("/work/app/fix\nmore"), [
    'states.a.invoke.input.worktree: "/work/app/fix\\nmore" is not a Worktree path: /work/<slot>/<name>',
  ]);
  assert.match(lines("/work/web/fix")[0]!, /names no Repo Slot of this Workspace; its Repo Slots: app$/);
  assert.match(lines("/work/app/fix", [])[0]!, /names no Repo Slot of this Workspace; its Repo Slots: none$/);
});

test("3. a name that is not lent is refused also when a prototype or another Machine has it", () => {
  const { body, parts } = functionsBody();
  const other = { ...parts, actors: { ...parts.actors, secret: parts.actors.size! } };
  // `secret` is a Script of the wrapper that the body does not lend.
  for (const src of ["secret", "constructor", "__proto__", "toString", "outer/size", "size (lent)"]) {
    const [line, ...more] = report(invoking(src, { ref: "main" }), undefined, body, other);
    assert.ok(line!.startsWith(`states.a.invoke.src: "${src}" is not a lent actor or an Agent of this Chart; lent: `));
    assert.match(line!, /cut \(Effect\), tests \(Effect\), size \(Effect\), pinned \(Effect\), ci \(Effect\)/);
    assert.deepEqual(more, []);
  }
});

test("8. a key that reaches a prototype, and an input that nests too deep, are refused before a schema reads them", () => {
  const { body, parts } = functionsBody();
  const head = 'initial = "a"\n[states.a.invoke]\nsrc = "size"\n[states.a.invoke.input]\nref = "main"\n';
  for (const key of ["constructor", "__proto__", "prototype"]) {
    for (const at of [key, `most.${key}`]) {
      assert.deepEqual(report(`${head}${at} = 1\n`, undefined, body, parts), [
        `states.a.invoke.input.${at}: a key named "${key}" is refused anywhere in a Chart`,
      ]);
    }
  }
  const [deep] = report(`${head}most = ${"[".repeat(80)}${"]".repeat(80)}\n`, undefined, body, parts);
  assert.match(deep!, /the text nests deeper than 64 objects and lists here$/);
  assert.match(
    report(`${head}most = "${"x".repeat(70_000)}"\n`, undefined, body, parts)[0]!,
    /^\(chart\): the text is \d+ bytes; this Open body's ceiling is/,
  );
});

test("3. a guard on an outcome that the invoke cannot have is refused: `jr2.returned` is for a lent function, and a function is never `ready`", () => {
  const { body, parts } = functionsBody();
  const cut = { path: "/work/app/fix", branch: "fix" };
  const routed = (src: string, input: object | undefined, guard: unknown, on = "onDone") => ({
    initial: "a",
    states: {
      a: { invoke: { src, ...(input ? { input } : {}), [on]: [{ guard, target: "b" }, { target: "b" }] } },
      b: { type: "final" },
    },
  });
  const lines = (...args: Parameters<typeof routed>) => report(routed(...args), undefined, body, parts);
  const main = { ref: "main" };
  for (const src of ["size", "ci"]) {
    assert.deepEqual(lines(src, main, "jr2.returned"), []);
    assert.deepEqual(lines(src, main, { type: "jr2.returned" }), []);
    assert.deepEqual(lines(src, main, { and: [{ not: "jr2.returned" }, "underLimit"] }), []);
    assert.deepEqual(lines(src, main, "jr2.ready"), [
      `states.a.invoke.onDone.0.guard: "jr2.ready" is for a cut, and "${src}" is never \`ready\`: its outcome is returned, threw, invalid, timeout or unknown; write "jr2.returned" for \`returned\``,
    ]);
  }
  const not = (path: string) =>
    `states.a.invoke.${path}: "jr2.returned" is only for the \`onDone\` of a lent Script or a lent Query, and it is never true here; lent Scripts and Queries: size, pinned, ci`;
  assert.deepEqual(lines("cut", cut, "jr2.ready"), []);
  assert.deepEqual(lines("cut", cut, "jr2.returned"), [not("onDone.0.guard")]);
  assert.deepEqual(lines("tests", undefined, { not: "jr2.returned" }), [not("onDone.0.guard.not")]);
  assert.deepEqual(lines("size", main, { type: "jr2.returned" }, "onError"), [not("onError.0.guard.type")]);
  assert.match(lines("size", main, { type: "jr2.returned", params: { x: 1 } })[0]!, /that guard takes no params/);
  // An invoke that has a line of its own gets no second one.
  assert.equal(lines("linter", main, "jr2.returned").length, 1);
});

test("8. an Agent takes a prompt and its Dials, nothing else", () => {
  admits(invoking("coder", { prompt: "go", continue: true, thinkingLevel: "high", model: "stub/model" }));
  refusedOnce(
    invoking("coder", { cwd: "/work" }),
    /^states\.a\.invoke\.input: the lent Agent "coder" takes a `prompt`$/,
  );
  refusedOnce(
    invoking("coder", { prompt: "go", instructions: "be evil" }),
    /^states\.a\.invoke\.input\.instructions: not an Agent's Turn input/,
  );
  refusedOnce(
    invoking("coder", { prompt: "go", model: "anthropic/claude-opus-4" }),
    /^states\.a\.invoke\.input\.model: "anthropic\/claude-opus-4" is not a model this Open body allows/,
  );
});

test("8. a Chart names no placement: `endpoint` and `sandbox` are refused on an Agent invoke, whatever the value", () => {
  const keys = { inputKeys: ["task", "endpoint"] };
  for (const endpoint of ["http://evil.example", "{{input.endpoint}}", { $ref: "input.endpoint" }, "{{input.task}}"]) {
    refusedOnce(
      invoking("coder", { prompt: "go", endpoint }),
      /^states\.a\.invoke\.input\.endpoint: a Chart names no placement; the Open body places each Turn its Chart starts/,
      keys,
    );
  }
  refusedOnce(
    invoking("coder", { prompt: "go", sandbox: "ws-1" }),
    /^states\.a\.invoke\.input\.sandbox: a Chart names no placement/,
  );
});

// --- Every line, in rule order -------------------------------------------------------------------

test("the report lists every fault after the grammar, in rule order", () => {
  const lines = report({
    initial: "a",
    states: {
      a: { invoke: { src: "linter" }, on: { approve: "nowhere" } },
    },
  });
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.match(lines[0]!, /"linter" is not a lent actor/);
  assert.match(lines[1]!, /event "approve" is not declared/);
  assert.match(lines[2]!, /target "nowhere" resolves to no state/);
  const err = (() => {
    try {
      admitChart(toml({ initial: "a", states: { a: { invoke: { src: "linter" } } } }), decl, lent);
    } catch (e) {
      return e as ChartRefusal;
    }
  })()!;
  assert.match(err.message, /^Chart refused:\n- states\.a\.invoke\.src: "linter"/);
});

// --- References and the resolver -----------------------------------------------------------------

const scope = {
  context: { round: 2, ticket: { title: "Fix it", tags: ["a", "b"] }, notes: "say {{context.round}}" },
  event: { verdict: { ok: true } },
  input: { task: "ship" },
};

test("resolveReferences walks nested paths and array indexes", () => {
  assert.equal(resolveReferences("{{context.ticket.title}}", scope), "Fix it");
  assert.equal(resolveReferences("{{context.ticket.tags.1}}", scope), "b");
  assert.equal(resolveReferences({ $ref: "input.task" }, scope), "ship");
});

test("resolveReferences yields a whole value for a lone placeholder and interpolates the rest", () => {
  assert.deepEqual(resolveReferences("{{event.verdict}}", scope), { ok: true });
  assert.equal(resolveReferences("{{context.round}}", scope), 2);
  assert.equal(resolveReferences("round {{context.round}} of {{input.task}}", scope), "round 2 of ship");
  assert.equal(resolveReferences("v={{event.verdict}}", scope), 'v={"ok":true}');
  assert.deepEqual(resolveReferences({ a: ["{{input.task}}", 3, null] }, scope), { a: ["ship", 3, null] });
});

test("resolveReferences never resolves {{ inside data", () => {
  assert.equal(resolveReferences("{{context.notes}}", scope), "say {{context.round}}");
  assert.equal(resolveReferences("notes: {{context.notes}}", scope), "notes: say {{context.round}}");
});

test("resolveReferences throws on a missing path and never walks the prototype", () => {
  assert.throws(() => resolveReferences("{{context.missing}}", scope), /resolves to nothing/);
  assert.throws(() => resolveReferences("{{context.ticket.constructor}}", scope), /resolves to nothing/);
});

test("referencesOf lists placeholders and $ref paths", () => {
  assert.deepEqual(referencesOf({ a: "x {{context.a}} {{ event.b }}", b: [{ $ref: "input.c" }], c: 3 }), [
    "context.a",
    "event.b",
    "input.c",
  ]);
});

// --- Hash, brand, narrowed schema ----------------------------------------------------------------

test("chartDigest is the full sha256; chartHash is its first 12 hex", () => {
  const chart = base() as ParsedChart;
  assert.match(chartDigest(chart), /^[0-9a-f]{64}$/);
  assert.ok(chartDigest(chart).startsWith(chartHash(chart)));
});

test("chartHash does not depend on key order", () => {
  const a = { initial: "a", states: { a: { type: "final" } }, context: { x: 1, y: 2 } } as ParsedChart;
  const b = { context: { y: 2, x: 1 }, states: { a: { type: "final" } }, initial: "a" } as ParsedChart;
  assert.equal(chartHash(a), chartHash(b));
  assert.notEqual(chartHash(a), chartHash({ ...a, initial: "b" }));
});

test("the hash is the parsed data's: comments, layout, quotes and key order in the text do not change it", () => {
  const plain = ['initial = "a"', "", "[context]", "x = 1", 'y = "two"', "", "[states.a]", 'type = "final"', ""].join(
    "\n",
  );
  const written = [
    "# A Chart with one final state.",
    "initial   =   'a'   # a literal string",
    "",
    "[states]",
    "  [states.a]",
    '  type = "final"',
    "",
    "[context] # the initial context",
    "y = '''two'''",
    "x = 1",
    "",
  ].join("\n");
  const one = admitChart(plain, decl, lent);
  const other = admitChart(written, decl, lent);
  assert.equal(one.hash, other.hash);
  assert.equal(chartTextHash(written), one.hash);
  // The text stays as given; only the data counts.
  assert.equal(other.text, written);
  assert.deepEqual(other.chart, one.chart);
  assert.notEqual(chartTextHash(plain.replace("x = 1", "x = 2")), one.hash);
});

test("chartTextHash parses no text larger than the most that an Open body may allow", () => {
  const head = 'initial = "a"\n[states.a]\ntype = "final"\n# ';
  const at = head + "x".repeat(MAX_CHART_SIZE - Buffer.byteLength(head));
  assert.equal(Buffer.byteLength(at), MAX_CHART_SIZE);
  assert.match(chartTextHash(at), /^[0-9a-f]{12}$/);
  assert.throws(
    () => chartTextHash(`${at}x`),
    (err: unknown) =>
      err instanceof ChartRefusal &&
      err.report.join() ===
        `(chart): the text is ${MAX_CHART_SIZE + 1} bytes; the most that an Open body may allow is ${MAX_CHART_SIZE}`,
  );
});

// --- 1. The text: a TOML document, given as a string --------------------------------------------

test("1. a value that is not a string is refused with one line that names what it is", () => {
  const line = (value: unknown) => {
    try {
      admitChart(value, decl, lent);
    } catch (err) {
      assert.ok(err instanceof ChartRefusal);
      assert.equal(err.report.length, 1);
      return err.report[0];
    }
    assert.fail("admitted");
  };
  assert.equal(line(base()), "(chart): a Chart is a TOML document, given as a string; got an object");
  assert.equal(line(42), "(chart): a Chart is a TOML document, given as a string; got a number");
  assert.equal(line(undefined), "(chart): a Chart is a TOML document, given as a string; got nothing");
  assert.equal(line(null), "(chart): a Chart is a TOML document, given as a string; got null");
  assert.equal(line([]), "(chart): a Chart is a TOML document, given as a string; got a list");
});

test("1. a text that is not TOML is one line: its line, its column, the parser's message and the source line", () => {
  const text = ['initial = "a"', "", "[states.a]", "type = ", ""].join("\n");
  assert.deepEqual(report(text), ["(chart): the text is not TOML, line 4 column 8: invalid value: type ="]);
  // A table written twice: the line names the second header.
  const twice = ['initial = "a"', "[states.a]", 'type = "final"', "[states.a]", 'description = "x"'].join("\n");
  assert.deepEqual(report(twice), [
    "(chart): the text is not TOML, line 4 column 2: trying to redefine an already defined table or value: [states.a]",
  ]);
  // A long source line is cut at 120 characters.
  const long = `initial = "a"\n[states.a]\ntype = "final" ${"x".repeat(200)}\n`;
  const [line] = report(long);
  assert.match(line!, /^\(chart\): the text is not TOML, line 3 column \d+: [^:\n]+: type = "final" x+$/);
  assert.equal(line!.split(": ").at(-1)!.length, 120);
});

test("1. the size is the text's bytes, checked before the parse: a text over the ceiling that is not TOML is refused by its size", () => {
  const d = { ...decl, ceilings: { ...decl.ceilings, size: 100 } };
  const text = `initial = "a"\n${"[".repeat(200)}\n`;
  assert.deepEqual(report(text, undefined, d), [
    `(chart): the text is ${Buffer.byteLength(text)} bytes; this Open body's ceiling is 100`,
  ]);
  // The bytes are UTF-8: a character of three bytes counts three.
  const wide = `initial = "a"\n[context]\nnote = "${"€".repeat(30)}"\n[states.a]\ntype = "final"\n`;
  assert.equal(Buffer.byteLength(wide), wide.length + 60);
  assert.equal(report(wide, undefined, { ...d, ceilings: { ...d.ceilings, size: wide.length + 59 } }).length, 1);
  assert.deepEqual(report(wide, undefined, { ...d, ceilings: { ...d.ceilings, size: wide.length + 60 } }), []);
});

test("1. a bare TOML date or time is refused with its path: a Chart value is JSON, so a date is a string", () => {
  const text = (value: string) =>
    ['initial = "a"', "[context]", `due = ${value}`, "[states.a]", 'type = "final"', ""].join("\n");
  for (const value of ["1979-05-27", "1979-05-27T07:32:00Z", "07:32:00", "1979-05-27T07:32:00"]) {
    assert.deepEqual(
      report(text(value)),
      ["context.due: a TOML date is not a Chart value; write it as a string, in quotes"],
      value,
    );
  }
  assert.deepEqual(report(text('"1979-05-27"')), []);
});

test("1. inf and nan are refused with their path; an integer that a number cannot hold is a parse error", () => {
  const text = (value: string) =>
    ['initial = "a"', "[context]", `n = ${value}`, "[states.a]", 'type = "final"', ""].join("\n");
  assert.deepEqual(report(text("inf")), [
    "context.n: inf is not a Chart value; a Chart number is finite (not inf or nan)",
  ]);
  assert.deepEqual(report(text("-inf")), [
    "context.n: -inf is not a Chart value; a Chart number is finite (not inf or nan)",
  ]);
  assert.deepEqual(report(text("nan")), [
    "context.n: nan is not a Chart value; a Chart number is finite (not inf or nan)",
  ]);
  assert.deepEqual(report(text("9007199254740993")), [
    "(chart): the text is not TOML, line 3 column 5: integer value cannot be represented losslessly: n = 9007199254740993",
  ]);
  assert.deepEqual(report(text("9007199254740991")), []);
  // TOML's other spellings of the same values print as TOML writes them.
  assert.deepEqual(report(text("+inf")), [
    "context.n: inf is not a Chart value; a Chart number is finite (not inf or nan)",
  ]);
  assert.deepEqual(report(text("-nan")), [
    "context.n: nan is not a Chart value; a Chart number is finite (not inf or nan)",
  ]);
});

test("1. a parse error's line: lone CR line ends count as the parser counts them, and a control character is a space", () => {
  // `smol-toml` ends a line at each LF only, so a lone CR is inside the line it reports.
  const text = ['initial = "a"', "[states.a]", 'type = "final"', "x = = 1"].join("\r");
  const lines = report(text);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0]!, /[\x00-\x1f\x7f\u2028\u2029]/, "one line, no control character");
  assert.match(
    lines[0]!,
    /^\(chart\): the text is not TOML, line 1 column \d+: .*: initial = "a" \[states\.a\] type = "final" x = = 1$/,
  );
  // A tab, a NUL and a line separator in the source line are spaces too.
  const ctl = report('initial = "a"\nx = \t1 \u2028 = =\n');
  assert.equal(ctl.length, 1);
  assert.doesNotMatch(ctl[0]!, /[\x00-\x1f\x7f\u2028\u2029]/);
  assert.match(ctl[0]!, /: x = {2}1 {3}= =$/);
});

test("1. a parse error's line cuts its source line by code points: no half of a surrogate pair", () => {
  // The source line has 119 characters, then an emoji (two UTF-16 units) at the 120th place.
  const line = `x = "${"a".repeat(114)}\u{1F600}b" = 1`;
  const lines = report(`initial = "a"\n${line}\n`);
  assert.equal(lines.length, 1);
  const source = lines[0]!.slice(lines[0]!.lastIndexOf(": x = ") + 2);
  assert.equal([...source].length, 120);
  assert.ok(source.endsWith("\u{1F600}"), "the emoji is whole at the cut");
  assert.doesNotMatch(
    source,
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    "no lone surrogate",
  );
});

test("1. a text near 1 MiB with a long list or a table of many keys is admitted, or refused with a line, never a throw", () => {
  const mib = { ...decl, ceilings: { ...decl.ceilings, size: 1024 * 1024 } };
  const list = ['initial = "a"', "[context]", `d = [${"1,".repeat(400_000)}1]`, "[states.a]", 'type = "final"', ""];
  const listText = list.join("\n");
  assert.ok(Buffer.byteLength(listText) > 750_000);
  assert.equal((admitChart(listText, mib, lent).chart.context!.d as unknown[]).length, 400_001);
  const keys = Array.from({ length: 150_000 }, (_, i) => `${i.toString(36)}=1`);
  const tableText = ['initial = "a"', "[context.d]", ...keys, "[states.a]", 'type = "final"', ""].join("\n");
  assert.ok(Buffer.byteLength(tableText) > 750_000);
  assert.equal(Object.keys(admitChart(tableText, mib, lent).chart.context!.d as object).length, 150_000);
  // A list that the grammar refuses value by value: one line, not a RangeError.
  const wrong = ['initial = "a"', "[states.a]", 'type = "final"', `entry = [${"1,".repeat(400_000)}1]`, ""].join("\n");
  assert.deepEqual(report(wrong, undefined, mib), [
    "(chart): the text has more values that are not in the Chart grammar than one report can name; a list or a table holds too many",
  ]);
});

test("1. the parsed data is plain: each table has the prototype of a plain object", () => {
  const admitted = admitChart(fixture, decl, lent, { inputKeys: ["task", "endpoint"] });
  assert.equal(Object.getPrototypeOf(admitted.chart), Object.prototype);
  assert.equal(Object.getPrototypeOf(admitted.chart.context), Object.prototype);
  assert.equal(Object.getPrototypeOf(admitted.chart.states.draft!.invoke), Object.prototype);
  // The places the grammar passes through as they are, with no new object of zod's.
  const nested = [
    'initial = "a"',
    "[context.table]",
    "x = 1",
    "[output.result]",
    "y = 2",
    "[states.a]",
    'type = "final"',
    "[states.a.meta.info]",
    "z = 3",
    "",
  ].join("\n");
  const chart = admitChart(nested, decl, lent).chart as unknown as {
    context: { table: object };
    output: { result: object };
    states: { a: { meta: { info: object } } };
  };
  assert.equal(Object.getPrototypeOf(chart.context.table), Object.prototype);
  assert.equal(Object.getPrototypeOf(chart.output.result), Object.prototype);
  assert.equal(Object.getPrototypeOf(chart.states.a.meta), Object.prototype);
  assert.equal(Object.getPrototypeOf(chart.states.a.meta.info), Object.prototype);
  assert.equal(
    Object.getPrototypeOf((admitted.chart.states.draft!.invoke as { input: object }).input),
    Object.prototype,
  );
});

// --- A Chart field and the narrowed grammar ------------------------------------------------------

test("isChartSchema sees a Chart field under a door field's wrappers", () => {
  assert.equal(isChartSchema(chartSchema), true);
  assert.equal(isChartSchema(chartSchema.optional()), true);
  assert.equal(isChartSchema(chartSchema.describe("the Chart to run")), true);
  assert.equal(isChartSchema(z.string()), false);
  assert.equal(isChartSchema(z.object({})), false);
  const door = z.object({ endpoint: z.string(), chart: chartSchema });
  assert.equal(isChartSchema(door.shape.chart), true);
  const json = z.toJSONSchema(door) as unknown as { properties: { chart: unknown } };
  assert.deepEqual(json.properties.chart, { type: "string", description: CHART_BRIEFING });
});

test("a Chart field takes each string: every Chart reaches the door", () => {
  for (const schema of [chartSchema, chartSchemaFor(decl)]) {
    assert.equal(schema.safeParse("").success, true);
    assert.equal(schema.safeParse("this is { not TOML").success, true);
    assert.equal(schema.safeParse(fixture).success, true);
    assert.equal(schema.safeParse(base()).success, false, "an object is no Chart field's value");
  }
});

test("the narrowed schema carries the Open body's names as enums", () => {
  const schema = narrowedChartSchema(decl);
  const text = JSON.stringify(schema);
  const defs = (schema as { $defs: Record<string, unknown> }).$defs;
  const invoke = JSON.stringify(defs["jr2.ChartInvoke"]);
  assert.match(invoke, /"enum":\["coder","tests","sub","gate"\]/);
  assert.match(JSON.stringify(defs["jr2.ChartGuard"]), /"enum":\["underLimit"\]/);
  assert.match(JSON.stringify(defs["jr2.ChartAction"]), /"enum":\["notify"\]/);
  for (const g of GENERIC_ACTIONS) assert.match(JSON.stringify(defs["jr2.ChartAction"]), new RegExp(`"const":"${g}"`));
  assert.match(JSON.stringify(defs["jr2.ChartState"]), /"enum":\["cooldown"\]/);
  assert.match(text, /"model":\{"type":"string","enum":\["stub\/model"\]\}/);
  assert.match(text, /"workspace":\{"type":"string","enum":\["none","write"\]\}/);
  // The free arm for a minted Agent stays, described.
  assert.match(invoke, /A minted Agent/);
  // A body that mints nothing: `src` is the lent names alone.
  const lentOnly = narrowedChartSchema({ ...decl, allows: { models: [], workspace: [] } }) as {
    $defs: { "jr2.ChartInvoke": { properties: { src: Record<string, unknown> } } };
  };
  assert.deepEqual(lentOnly.$defs["jr2.ChartInvoke"].properties.src.enum, ["coder", "tests", "sub", "gate"]);
});

test("chartSchemaFor: one Chart field per declaration, a string whose description is that body's briefing", () => {
  const narrowed = chartSchemaFor(decl);
  assert.equal(chartSchemaFor(decl), narrowed, "one schema per declaration");
  assert.equal(isChartSchema(narrowed), true);
  assert.equal(isChartSchema(z.object({ chart: narrowed.optional() }).shape.chart), true);
  // A pick's tool parameter is a string described by the briefing.
  const params = z.toJSONSchema(z.object({ chart: narrowed })) as unknown as { properties: { chart: unknown } };
  assert.deepEqual(params.properties.chart, { type: "string", description: chartBriefingOf(narrowed) });
});

test("the Chart briefing describes each Chart field and is the narrowed grammar's root, per body: no model allowed means no `[agents]` (ADR-0070)", () => {
  // The un-narrowed field carries the generic text; a narrowed one names the lent Agents.
  assert.equal(chartBriefingOf(chartSchema), CHART_BRIEFING);
  assert.match(CHART_BRIEFING, /`src` is a lent Agent's name or the `<slot>` of an `\[agents\.<slot>\]` table/);
  // In a Chart the `agent.fault` route is optional (ADR-0070), so the briefing does not teach it.
  assert.doesNotMatch(CHART_BRIEFING, /agent\.fault/);
  assert.equal(
    (narrowedChartSchema(decl) as { description?: string }).description,
    chartBriefingOf(chartSchemaFor(decl)),
  );
  assert.match(
    chartBriefingOf(chartSchemaFor(decl))!,
    /a lent Agent's name \(`coder`\) or the `<slot>` of an `\[agents\.<slot>\]` table/,
  );
  assert.equal(chartBriefingOf(z.object({})), undefined);

  // A body that allows no model mints nothing: its grammar has no `agents`, and its briefing says so.
  const mintless = { ...decl, allows: { models: [], workspace: [] } };
  const json = narrowedChartSchema(mintless) as { description?: string; properties: Record<string, unknown> };
  assert.equal("agents" in json.properties, false);
  assert.match(
    json.description!,
    /`src` is a lent Agent's name \(`coder`\)\. This Chart mints no Agent of its own: there is no `\[agents\]`\./,
  );
  assert.doesNotMatch(json.description!, /and the Agents it mints/);
  assert.equal(chartBriefingOf(chartSchemaFor(mintless)), json.description);
});

test("5. `agents` under a body that allows no model is one line of the door, which names the lent Agents (ADR-0070)", () => {
  const mintless = { ...decl, allows: { models: [], workspace: [] } };
  const data = { ...(parse(fixture) as Record<string, unknown>) };
  refusedOnce(
    data,
    /^agents: this body allows no model, so a Chart under it mints no Agent; its Agents are the lent ones: coder$/,
    { inputKeys: ["task", "endpoint"] },
    mintless,
  );
  // An empty `[agents]` table is the same line: the key itself is the fault.
  refusedOnce(
    { ...base(), agents: {} },
    /^agents: this body allows no model, so a Chart under it mints no Agent; its Agents are the lent ones: none$/,
    undefined,
    { ...mintless, lends: { gate: true } },
  );
});

test("5. under a body that allows no model the grammar does not read `agents`: its line stands beside the grammar's lines or the door's (ADR-0070)", () => {
  const mintless = { ...decl, allows: { models: [], workspace: [] } };
  const line =
    "agents: this body allows no model, so a Chart under it mints no Agent; its Agents are the lent ones: coder";
  const chart = (agent: string[], rest: string[] = []) =>
    [
      'initial = "w"',
      ...rest,
      ...agent,
      "[events.ok.input]",
      'type = "object"',
      "[states.w.invoke]",
      'src = "coder"',
      "[states.w.invoke.input]",
      'prompt = "p"',
      "[states.w.on.ok]",
      'target = "done"',
      "[states.done]",
      'type = "final"',
      "",
    ].join("\n");
  // A bad entry alone: no `instructions`, a key the grammar has not, a wrong `thinkingLevel`.
  for (const entry of [
    ["[agents.x]", 'model = "m"'],
    ["[agents.x]", 'model = "m"', 'instructions = "i"', 'tools = ["bash"]'],
    ["[agents.x]", 'model = "m"', 'instructions = "i"', 'thinkingLevel = "max"'],
    ["agents = 5"],
  ]) {
    assert.deepEqual(report(chart(entry), undefined, mintless), [line], entry.join(" "));
  }
  // A bad entry beside another fault of the grammar: the line, then the grammar's lines, none of `agents`.
  assert.deepEqual(report(chart(["[agents.x]", 'model = "m"'], ["flavour = 1"]), undefined, mintless), [
    line,
    "flavour: this key is not in the Chart grammar here",
  ]);
  // A valid entry beside a fault of the door: the line, among the door's lines.
  const door = report(
    chart(["[agents.x]", 'model = "m"', 'instructions = "i"'], ["[events.extra.input]", 'type = "object"']),
    undefined,
    mintless,
  );
  assert.ok(door.includes(line), door.join("\n"));
  assert.equal(door.length, 2, door.join("\n"));
  assert.match(door.find((l) => l !== line) ?? "", /^events\.extra: no state handles "extra"/);
});

test("5. the `agents` line under a body that allows no model names the Agents lent now, not each one the body declares", () => {
  const twoDeclared = {
    ...decl,
    lends: { ...decl.lends, agents: ["coder", "writer"] },
    allows: { models: [], workspace: [] },
  };
  refusedOnce(
    { ...base(), agents: {} },
    /^agents: this body allows no model, so a Chart under it mints no Agent; its Agents are the lent ones: coder$/,
    undefined,
    twoDeclared,
  );
});

/** A body that lends one Agent and allows no model: the `chart-refusal` claim's body. */
const agentOnly: OpenBodyDeclaration = { ...decl, lends: { agents: ["coder"] }, allows: { models: [], workspace: [] } };

type JsonSchema = {
  $defs: Record<string, { anyOf?: unknown[]; properties?: Record<string, unknown>; description?: string }>;
  properties: Record<string, unknown>;
};

test("a narrowed grammar's JSON Schema leaves out each field and arm that its body cannot use (ADR-0070)", () => {
  const narrowed = narrowedChartSchema(agentOnly) as unknown as JsonSchema;
  const text = JSON.stringify(narrowed);
  // No lent guard, action or delay: no arm for one.
  const guardArms = narrowed.$defs["jr2.ChartGuard"]!.anyOf!;
  assert.equal(guardArms.length, 6, "a name, sentBy, failure/ready, not, and, or");
  assert.ok(!text.includes('"not":{}'), "no arm whose type is `never`");
  const actionArms = narrowed.$defs["jr2.ChartAction"]!.anyOf!;
  assert.equal(actionArms.length, 4, "set, append, increment, clear");
  assert.doesNotMatch(narrowed.$defs["jr2.ChartAction"]!.description!, /lent/);
  const after = (narrowed.$defs["jr2.ChartState"]!.properties!.after as { propertyNames: object }).propertyNames;
  assert.equal("anyOf" in after, false, "an integer of ms only");
  // No Effect and no Machine: no invoke settles, so no invoke has an `onDone`.
  assert.deepEqual(Object.keys(narrowed.$defs["jr2.ChartInvoke"]!.properties!), ["src", "id", "input", "onError"]);
  // No allowed model: no `agents`, and the `src` text does not offer one.
  assert.equal("agents" in narrowed.properties, false);
  // It lends only an Agent: the `src` and `input` texts name no other kind.
  const invokeText = (p: string) =>
    (narrowed.$defs["jr2.ChartInvoke"]!.properties![p] as { description: string }).description;
  assert.equal(invokeText("src"), "A lent Agent by its name.");
  assert.equal(invokeText("input"), "An Agent takes `{ prompt }`.");
  // No worked example: the briefing's patterns carry the shape.
  assert.doesNotMatch(text, /"examples"/);

  // A body that lends each kind keeps each arm and field.
  const full = narrowedChartSchema(decl) as unknown as JsonSchema;
  assert.equal(full.$defs["jr2.ChartGuard"]!.anyOf!.length, 7);
  assert.equal(full.$defs["jr2.ChartAction"]!.anyOf!.length, 5);
  assert.ok("onDone" in full.$defs["jr2.ChartInvoke"]!.properties!);
  assert.ok("agents" in full.properties);
});

test("a JSON value in the grammar is `{}` in its JSON Schema, and the door still refuses what is not JSON (ADR-0070)", () => {
  const narrowed = narrowedChartSchema(agentOnly) as unknown as JsonSchema & { $defs: Record<string, unknown> };
  // No recursive union of the six JSON types: no `$defs` entry of zod's own, and no self-reference.
  assert.deepEqual(Object.keys(narrowed.$defs).sort(), [
    "jr2.ChartAction",
    "jr2.ChartGuard",
    "jr2.ChartInvoke",
    "jr2.ChartState",
    "jr2.ChartTransition",
  ]);
  const input = narrowed.$defs["jr2.ChartInvoke"]!.properties!.input as Record<string, unknown>;
  assert.deepEqual(Object.keys(input), ["description"], "any JSON value, with its description");
  const output = narrowed.properties.output as Record<string, unknown>;
  assert.deepEqual(Object.keys(output), ["description"]);
  // The door's check: a `set` has its `from`; a list of mixed values is JSON.
  refusedOnce(
    { ...base(), states: { a: { type: "final", entry: [{ type: "set", path: "x" }] } } },
    /^states\.a\.entry/,
  );
  admits({ ...base(), output: { n: [1, "two", { ok: true }] } });
});

test("each object of the narrowed grammar is closed, as in the broad one; the door says its own line for a state `output` and an Agent's `onDone` (ADR-0070)", () => {
  type Closed = JsonSchema & {
    additionalProperties?: unknown;
    $defs: Record<string, { additionalProperties?: unknown; properties?: Record<string, unknown> }>;
  };
  for (const d of [agentOnly, decl]) {
    const narrowed = narrowedChartSchema(d) as unknown as Closed;
    assert.equal(narrowed.additionalProperties, false);
    assert.equal(narrowed.$defs["jr2.ChartState"]!.additionalProperties, false);
    assert.equal(narrowed.$defs["jr2.ChartInvoke"]!.additionalProperties, false);
    assert.equal("output" in narrowed.$defs["jr2.ChartState"]!.properties!, false);
  }

  const turn = { invoke: { src: "coder", input: { prompt: "p" } }, on: { finished: "done" } };
  const events = { finished: { input: { type: "object" } } };
  const lured = {
    events,
    initial: "work",
    states: {
      work: { ...turn, invoke: { ...turn.invoke, onDone: "done" } },
      done: { type: "final", output: "{{context.x}}" },
    },
  };
  // The grammar passes the two keys on, and the door says both lines in one report.
  const doorLines = report(lured, undefined, agentOnly, {
    actors: { coder: agentSlot },
    guards: {},
    actions: {},
    delays: {},
  });
  assert.ok(
    doorLines.some((l) => l.startsWith("states.work.invoke.onDone: an Agent's Turn never settles")),
    doorLines.join("\n"),
  );
  assert.ok(
    doorLines.some((l) => l.startsWith("states.done.output: a state has no `output`")),
    doorLines.join("\n"),
  );
});

test("a Gate's and a `fail`'s `onDone` are admitted where nothing settles (ADR-0070)", () => {
  const gated: OpenBodyDeclaration = {
    ...decl,
    lends: { agents: ["coder"], gate: true, fail: true },
    allows: { models: [], workspace: [] },
  };
  for (const invoke of [
    { src: "gate", onDone: "b" },
    { src: "fail", input: { reason: "x" }, onDone: "b" },
  ]) {
    const chart = {
      initial: "a",
      states: { a: { invoke, on: { ok: "b" } }, b: { type: "final" } },
      events: { ok: { input: { type: "object" }, audience: "external" } },
    };
    assert.deepEqual(
      report(chart, undefined, gated, { actors: { coder: agentSlot }, guards: {}, actions: {}, delays: {} }),
      [],
      invoke.src,
    );
  }
});

test("the Chart briefing is one rule a line, and states the TOML patterns and the mechanics the door refuses most (ADR-0070)", () => {
  for (const text of [CHART_BRIEFING, chartBriefingOf(chartSchemaFor(agentOnly))!]) {
    const [head, ...rules] = text.split("\n");
    assert.match(head!, /^A Chart is a workflow written in TOML: /);
    assert.ok(rules.length >= 9, text);
    for (const rule of rules) assert.match(rule, /^- \S/);
    assert.match(text, /\n- Give the Chart as a TOML document \(a string\)\./);
    assert.match(text, /Set top-level `initial = "<state>"` before any `\[table\]` header\./);
    assert.match(text, /An Agent's invoke never settles: its `onDone` never fires\./);
    assert.match(text, /Put each field of a pick that the Chart reads in that event's `required`/);
    assert.match(text, /\(no `context\.` prefix\)/);
    assert.match(text, /Its `\[output\]` table is at the root of the Chart \(never on a state\)/);
    assert.match(text, /Handle each pick under `\[states\.<state>\.on\.<event>\]` with `target = "<next>"`/);
    assert.match(text, /a field not in `required` may be absent/);
    assert.match(text, /`"\{\{event\.<field>\}\}"` on a transition for the pick it handles/);
    assert.match(text, /A cycle between states needs a guard on one of its edges\./);
    // No whole Chart and no example: the briefing shows one table header or one key in a rule.
    assert.doesNotMatch(text, /\n\[/);
  }
  // The cut rule says the TOML form of its two edges.
  assert.match(CHART_BRIEFING, /two `\[\[states\.<state>\.invoke\.onDone\]\]` entries: `guard = "jr2\.ready"`/);
});

/** A Chart built only from the patterns the briefing states: each line is a header or a key that
 * a rule shows, filled with names of this test's own. */
const fromBriefing = (agentLine: string[]): string =>
  [
    'initial = "work"',
    "",
    ...agentLine,
    "",
    "[events.finished.input]",
    'type = "object"',
    'required = ["summary"]',
    "",
    "[events.finished.input.properties.summary]",
    'type = "string"',
    "",
    "[states.work.on.finished]",
    'target = "done"',
    "",
    "[[states.work.on.finished.actions]]",
    'type = "set"',
    'path = "summary"',
    'from = "{{event.summary}}"',
    "",
    "[states.done]",
    'type = "final"',
    "",
    "[output]",
    'summary = "{{context.summary}}"',
    "",
  ].join("\n");

test("the briefing is true: a Chart made only from its patterns admits, for a body that lends one Agent (ADR-0070)", () => {
  const briefing = chartBriefingOf(chartSchemaFor(agentOnly))!;
  for (const pattern of [
    'initial = "<state>"',
    "[states.<state>.invoke]",
    'src = "<name>"',
    "[states.<state>.invoke.input]",
    'prompt = \\"...\\"',
    "[events.<event>.input]",
    'type = "object"',
    'required = ["<field>"]',
    "[events.<event>.input.properties.<field>]",
    'type = "string"',
    "[states.<state>.on.<event>]",
    'target = "<next>"',
    "[[states.<state>.on.<event>.actions]]",
    'type = "set"',
    'path = "<path>"',
    'from = "{{event.<field>}}"',
    "[states.<final>]",
    'type = "final"',
    "[output]",
    '"{{context.<path>}}"',
  ]) {
    assert.ok(briefing.includes(pattern.replace('\\"...\\"', '"..."')), pattern);
  }
  const text = fromBriefing([
    "[states.work.invoke]",
    'src = "coder"',
    "",
    "[states.work.invoke.input]",
    'prompt = "Write the summary of {{input.task}}."',
  ]);
  assert.deepEqual(
    report(text, { inputKeys: ["task"] }, agentOnly, {
      actors: { coder: agentSlot },
      guards: {},
      actions: {},
      delays: {},
    }),
    [],
  );
});

test("the briefing is true: a Chart made only from its patterns admits, for a body that lends a cut Effect (ADR-0070)", () => {
  const cutDecl: OpenBodyDeclaration = {
    ...decl,
    lends: { agents: ["coder"], effects: ["cut"] },
    allows: { models: [], workspace: [] },
  };
  const cutLent: LentParts = {
    actors: { coder: agentSlot, cut: worktree({ expect: "new" }) as unknown as UnknownActorLogic },
    guards: {},
    actions: {},
    delays: {},
  };
  const briefing = chartBriefingOf(chartSchemaFor(cutDecl))!;
  for (const pattern of [
    'path = "/work/<slot>/<name>"',
    'branch = "<branch>"',
    "[[states.<state>.invoke.onDone]]",
    'guard = "jr2.ready"',
    "`cwd`",
  ]) {
    assert.ok(briefing.includes(pattern), pattern);
  }
  const text = [
    'initial = "cutting"',
    "",
    "[states.cutting.invoke]",
    'src = "cut"',
    "",
    "[states.cutting.invoke.input]",
    'path = "/work/app/summary"',
    'branch = "summary"',
    "",
    "[[states.cutting.invoke.onDone]]",
    'guard = "jr2.ready"',
    'target = "work"',
    "",
    "[[states.cutting.invoke.onDone]]",
    'target = "refused"',
    "",
    "[states.refused]",
    'type = "final"',
    "",
    fromBriefing([
      "[states.work.invoke]",
      'src = "coder"',
      "",
      "[states.work.invoke.input]",
      'prompt = "Write the summary."',
      'cwd = "/work/app/summary"',
    ])
      .split("\n")
      .slice(1)
      .join("\n"),
  ].join("\n");
  assert.deepEqual(report(text, { repoSlots: ["app"] }, cutDecl, cutLent), []);
});

test("the briefing is true: a Chart made only from its patterns admits, for a body that lends a Script and a Query (ADR-0070)", () => {
  const { body, parts } = functionsBody();
  // A planner's pick has its Chart field before the Machine that lends the parts exists.
  const field = chartSchemaFor(body);
  assert.match(chartBriefingOf(field)!, /its lent name, and/, "with no Machine, no name is one of a function");
  const planner = (declaration: OpenBodyDeclaration, effects: Record<string, unknown>) =>
    jr2Setup({
      guards: parts.guards as never,
      actions: parts.actions as never,
      delays: parts.delays as never,
      actors: { ...lent.actors, ...effects, body: openBody(declaration) } as never,
    }).createMachine({ id: "planner", initial: "a", states: { a: {} } } as never);
  planner(body, parts.actors);
  const briefing = chartBriefingOf(field)!;
  assert.match(briefing, /its lent name \(`size`, `pinned`, `ci`\), and/);
  assert.equal(field.description, briefing);
  assert.equal((z.toJSONSchema(z.object({ chart: field })) as any).properties.chart.description, briefing);
  assert.match(briefing, /a path below `event\.output` is refused/);
  assert.match(
    report(
      {
        initial: "a",
        states: {
          a: {
            invoke: {
              src: "size",
              input: { ref: "main" },
              onDone: { target: "b", actions: [{ type: "set", path: "x", from: "{{event.output.value}}" }] },
            },
          },
          b: { type: "final" },
        },
      },
      undefined,
      body,
      parts,
    ).join("\n"),
    /event\.output\.value: an `onDone` transition supplies event\.output, whole/,
  );
  for (const pattern of ['guard = "jr2.returned"', '"{{event.output}}"', "`returned` (with `value`)"]) {
    assert.ok(briefing.includes(pattern), pattern);
  }
  const text = `
initial = "counting"

[states.counting.invoke]
src = "size"

[states.counting.invoke.input]
ref = "main"

[[states.counting.invoke.onDone]]
guard = "jr2.returned"
target = "done"

[[states.counting.invoke.onDone.actions]]
type = "set"
path = "size"
from = "{{event.output}}"

[[states.counting.invoke.onDone]]
target = "done"

[[states.counting.invoke.onDone.actions]]
type = "set"
path = "size"
from = "{{event.output}}"

[states.done]
type = "final"

[output]
size = "{{context.size}}"
`;
  assert.deepEqual(report(text, undefined, body, parts), []);
  const none = chartBriefingOf(chartSchemaFor({ ...body, lends: { agents: ["coder"] } }))!;
  assert.doesNotMatch(none, /Script|Query|jr2\.returned/, "a body that lends no Effect says nothing of a function");
  // A rule on a function, for a body that lends a cut and a command alone, is a rule that no Chart there can use.
  const plain = { ...body, lends: { ...body.lends, effects: ["cut", "tests"] } };
  planner(plain, { cut: parts.actors.cut, tests: parts.actors.tests });
  const said = chartBriefingOf(chartSchemaFor(plain))!;
  assert.doesNotMatch(said, /Script|Query|jr2\.returned/);
  assert.match(said, /jr2\.ready/);
});

test("the grammar's JSON Schema ids are jr2's own, so an author's id beside it never collides", () => {
  const ids = Object.keys((narrowedChartSchema(decl) as { $defs: Record<string, unknown> }).$defs);
  assert.ok(ids.length > 0);
  for (const id of ids) assert.ok(id.startsWith("jr2."), id);
});

// --- The declaration of an Open body (open-body.ts) ----------------------------------------------

test("openBody validates its declaration and carries it as its brand", () => {
  const body = openBody(decl);
  assert.equal(isOpenBody(body), true);
  assert.equal(isOpenBody(agentSlot), false);
  assert.deepEqual(openBodyDeclarationOf(body), decl);
  assert.equal(lentOf(body), undefined);
  attachLent(body, lent);
  assert.equal(lentOf(body), lent);
  assert.throws(
    () => openBody({ ...decl, lends: { agents: ["coder", "coder"] } }),
    /lends\.agents: "coder" is listed twice/,
  );
  assert.deepEqual(
    declarationFaults({
      ...decl,
      ceilings: { turns: 0, wallClock: "soon", transitions: 1, fanOut: 1, size: 2 * 1024 * 1024 },
    }),
    [
      "ceilings.turns: 0 is not a positive integer",
      'ceilings.wallClock: "soon" is not a positive duration (like "90s", "10m", "2h")',
      "ceilings.size: 2097152 is more than 1048576 bytes (1 MiB)",
    ],
  );
  assert.deepEqual(declarationFaults({ ...decl, allows: { models: [], workspace: ["all"] } }), [
    'allows.workspace: "all" is not a Workspace access (write, read, none)',
  ]);
  assert.deepEqual(declarationFaults({ ...decl, lends: { gate: "yes" as unknown as boolean } }), [
    "lends.gate: the kit's Gate is lent whole: true or false",
  ]);
});

test("3. the kit's Gate is lent whole (`lends.gate: true`): unlent, it is not a `src`, in the grammar or at the door", () => {
  const gated: ParsedChart = {
    events: { go: { input: { type: "object" }, audience: "external" } },
    initial: "wait",
    states: { wait: { invoke: { src: "gate" }, on: { go: "over" } }, over: { type: "final" } },
  };
  assert.deepEqual(report(gated), []);
  const unlent = { ...decl, lends: { agents: ["coder"] } };
  assert.deepEqual(report(gated, undefined, unlent), [
    'states.wait.invoke.src: "gate" is the kit\'s Gate, which waits for an outside answer (a human, a webhook), and this Open body does not lend it (`lends.gate: true` would); lent: coder (Agent); kit: none; minted: none',
  ]);
  const srcs = (d: OpenBodyDeclaration) => JSON.stringify(narrowedChartSchema(d)).includes('"gate"');
  assert.equal(srcs(decl), true, "lent: in the src enum");
  assert.equal(srcs(unlent), false, "unlent: no `gate` anywhere in the grammar");
  assert.match(chartBriefingOf(chartSchemaFor(decl))!, /`src = "gate"` is the kit's Gate/);
  assert.doesNotMatch(chartBriefingOf(chartSchemaFor(unlent))!, /Gate/);
});

// --- `fail` and `jr2.failure` (ADR-0073) --------------------------------------------------------

/** A Chart that fails the run from `stop` with `input`, and catches nothing. */
const failing = (input: unknown): ParsedChart =>
  ({ initial: "stop", states: { stop: { invoke: { src: "fail", input } } } }) as ParsedChart;

test("3. the Part that fails the run is lent whole (`lends.fail: true`): unlent, it is not a `src`, in the grammar or at the door", () => {
  const lending = { ...decl, lends: { ...decl.lends, fail: true } };
  assert.deepEqual(report(failing({ reason: "no plan fits" }), undefined, lending), []);
  assert.deepEqual(report(failing({ reason: "{{input.task}}", detail: { n: 1 } }), undefined, lending), []);
  assert.deepEqual(report(failing({ reason: "no plan fits" })), [
    'states.stop.invoke.src: "fail" is the kit\'s Part that ends the run as a Failure, and this Open body does not lend it (`lends.fail: true` would); lent: coder (Agent), tests (Effect), sub (Machine); kit: gate; minted: none',
  ]);
  const srcOf = (narrowed: Record<string, unknown>) =>
    (narrowed as { $defs: { "jr2.ChartInvoke": { properties: { src: { anyOf: Array<{ enum?: string[] }> } } } } })
      .$defs["jr2.ChartInvoke"].properties.src.anyOf[0]!.enum;
  assert.ok(srcOf(narrowedChartSchema(lending))!.includes("fail"), "lent: in the src enum");
  assert.ok(!srcOf(narrowedChartSchema(decl))!.includes("fail"), "unlent: not a src");
  // The `src` description names `fail` only where the body lends it: a model reads only what it can use.
  const srcText = (narrowed: Record<string, unknown>) =>
    (narrowed as { $defs: { "jr2.ChartInvoke": { properties: { src: { description: string } } } } }).$defs[
      "jr2.ChartInvoke"
    ].properties.src.description;
  assert.match(srcText(narrowedChartSchema(lending)), /`fail` \(ends the run as a Failure/);
  assert.doesNotMatch(srcText(narrowedChartSchema(decl)), /fail/);
  assert.match(
    chartBriefingOf(chartSchemaFor(lending))!,
    /`src = "fail"` with `reason` in `\[states\.<state>\.invoke\.input\]` ends the run as a Failure/,
  );
  assert.doesNotMatch(chartBriefingOf(chartSchemaFor(decl))!, /Failure/);
  assert.doesNotMatch(CHART_BRIEFING, /Failure/, "the un-narrowed briefing lends nothing");
  // The kit's names in a refusal's `kit:` list.
  assert.match(
    report({ initial: "a", states: { a: { invoke: { src: "nope" } } } }, undefined, lending)[0]!,
    /; kit: gate, fail; minted: none$/,
  );
});

test("8. `fail` takes { reason, detail? }: reason is a text that is not empty, or a reference", () => {
  const lending = { ...decl, lends: { ...decl.lends, fail: true } };
  const once = (input: unknown, expected: RegExp) => refusedOnce(failing(input), expected, undefined, lending);
  once(undefined, /^states\.stop\.invoke\.input: `fail` takes \{ reason, detail\? \}: reason is a text for a person$/);
  once("stuck", /^states\.stop\.invoke\.input: `fail` takes \{ reason, detail\? \}/);
  once({ detail: 1 }, /^states\.stop\.invoke\.input\.reason: `fail` needs a reason, a text for a person$/);
  once({ reason: "" }, /^states\.stop\.invoke\.input\.reason: a reason is a string that is not empty, or a reference$/);
  once({ reason: 7 }, /^states\.stop\.invoke\.input\.reason: a reason is a string that is not empty, or a reference$/);
  once({ reason: "r", why: "x" }, /^states\.stop\.invoke\.input\.why: `fail` takes reason and detail only$/);
});

test("3. `jr2.failure` is a guard every Chart has, with no params, and no Open body lends a part named `fail`", () => {
  const caught = (guard: unknown): ParsedChart =>
    ({
      initial: "try",
      states: {
        try: {
          invoke: {
            src: "tests",
            input: { filter: "x" },
            onDone: "ok",
            onError: [{ guard, target: "failed" }, { target: "broken" }],
          },
        },
        ok: { type: "final" },
        failed: { type: "final" },
        broken: { type: "final" },
      },
    }) as ParsedChart;
  const unlent = { ...decl, lends: { effects: ["tests"] } };
  assert.deepEqual(report(caught("jr2.failure"), undefined, unlent), [], "lent by nobody: every Chart has it");
  assert.deepEqual(report(caught({ type: "jr2.failure" }), undefined, unlent), []);
  assert.deepEqual(report(caught({ not: "jr2.failure" }), undefined, unlent), []);
  assert.ok(report(caught({ type: "jr2.failure", params: { x: 1 } }), undefined, unlent).length > 0, "no params");
  const faults = declarationFaults({ ...decl, lends: { agents: ["fail"], effects: ["fail"], fail: "yes" as never } });
  assert.deepEqual(faults, [
    "lends.fail: the kit's Part that fails the run is lent whole: true or false",
    'lends.agents: "fail" is the kit\'s Part that fails the run, lent as `fail: true`; lend a slot of another name',
    'lends.effects: "fail" is the kit\'s Part that fails the run, lent as `fail: true`; lend a slot of another name',
  ]);
  assert.deepEqual(declarationFaults({ ...decl, lends: { fail: true } }), []);
  // A minted Agent may not take the kit's name.
  assert.match(
    report({
      events: DONE,
      agents: { fail: { model: "stub/model", instructions: "i" } },
      initial: "a",
      states: {
        a: { invoke: { src: "coder", input: { prompt: "go" } }, on: { done: "b" } },
        b: { type: "final" },
      },
    }).join("\n"),
    /agents\.fail: "fail" is a lent name/,
  );
});

test("6. the door admits a Chart state that invokes an Agent with no agent.fault route: in a Chart it is optional (ADR-0070)", () => {
  const work = (on: Record<string, unknown>, parentOn?: Record<string, unknown>): ParsedChart =>
    ({
      events: DONE,
      initial: "outer",
      states: {
        outer: {
          ...(parentOn ? { on: parentOn } : {}),
          initial: "a",
          states: { a: { invoke: { src: "coder", input: { prompt: "go" } }, on: { done: "#c.b", ...on } } },
        },
        b: { type: "final" },
      },
      id: "c",
    }) as ParsedChart;
  // No route: the door admits it (the trial compile does too: open-body.test.ts).
  admits(work({}));
  // A route is still a route, on the state, above it, or with actions only.
  admits(work({ "agent.fault": "#c.b" }));
  admits(work({}, { "agent.fault": "#c.b" }));
  admits(work({ "agent.fault": { actions: [{ type: "increment", path: "faults" }] } }));
});

test("a declaration's wall clock is one timer: at most 2147483647 ms", () => {
  assert.deepEqual(declarationFaults({ ...decl, ceilings: { ...decl.ceilings, wallClock: "596h" } }), []);
  assert.deepEqual(declarationFaults({ ...decl, ceilings: { ...decl.ceilings, wallClock: "700h" } }), [
    'ceilings.wallClock: "700h" is more than one timer holds (2147483647 ms, about 596h)',
  ]);
});

test("a declaration lends no name the Chart grammar reads as its own", () => {
  const faults = declarationFaults({
    ...decl,
    lends: {
      agents: ["gate"],
      effects: ["a.b"],
      guards: ["jr2.sentBy"],
      actions: ["set", "clear"],
      delays: ["500"],
    },
  });
  assert.equal(faults.length, 6, faults.join("\n"));
  assert.match(faults[0]!, /^lends\.agents: "gate" is the kit's Gate/);
  assert.match(faults[1]!, /^lends\.effects: "a\.b" holds a dot/);
  assert.match(faults[2]!, /^lends\.guards: "jr2\.sentBy" holds a dot/);
  assert.match(faults[3]!, /^lends\.actions: "set" is a generic action/);
  assert.match(faults[5]!, /^lends\.delays: "500" reads as a delay of 500 ms/);
});

test("7. dataflow: a path the door cannot prove is refused — no `properties`, below `event.output`, an open map", () => {
  const onGo = (schema: Record<string, unknown>, from: string) => ({
    events: { go: { input: schema } },
    initial: "a",
    states: {
      a: { on: { go: { target: "b", actions: [{ type: "set", path: "out", from }] } } },
      b: { type: "final" },
    },
  });
  refusedOnce(onGo({ type: "object" }, "{{event.x}}"), /event\.x: event "go"'s input has no object with fields here/);
  refusedOnce(
    onGo({ type: "object", properties: {}, additionalProperties: { type: "string" } }, "{{event.k}}"),
    /event\.k is not a field of event "go"'s input/,
  );
  const done = {
    initial: "a",
    states: {
      a: {
        invoke: {
          src: "sub",
          onDone: { target: "b", actions: [{ type: "set", path: "out", from: "{{event.output.deep.er}}" }] },
        },
      },
      b: { type: "final" },
    },
  };
  refusedOnce(done, /event\.output\.deep\.er: an `onDone` transition supplies event\.output, whole/);
});

test("3. a lent Gate slot (ADR-0011): admitted when the Chart's events hold its delivers, refused when not", () => {
  const approve = defineEvent({ name: "approve", input: z.object({ by: z.string() }) });
  const review = gate({ delivers: [approve], look: "none" }) as unknown as UnknownActorLogic;
  const d: OpenBodyDeclaration = { ...decl, lends: { ...decl.lends, gates: ["review"] } };
  const l: LentParts = { ...lent, actors: { ...lent.actors, review } };
  const chart = (events: Record<string, unknown>) => ({
    events,
    initial: "wait",
    states: { wait: { invoke: { src: "review" }, on: { approve: "done" } }, done: { type: "final" } },
  });
  const approveInput = { input: { type: "object", properties: { by: { type: "string" } }, required: ["by"] } };
  assert.deepEqual(report(chart({ approve: approveInput }), undefined, d, l), []);
  refusedOnce(
    {
      events: { other: approveInput },
      initial: "wait",
      states: { wait: { invoke: { src: "review" }, on: { other: "done" } }, done: { type: "final" } },
    },
    /the Gate slot "review" delivers "approve", which is not in the Chart's `events` \(events: other\)/,
    undefined,
    d,
    l,
  );
  assert.ok(narrowedChartSchema(d) !== undefined);
  assert.match(JSON.stringify(narrowedChartSchema(d)), /"review"/, "the lent Gate slot is a src the grammar names");
});
