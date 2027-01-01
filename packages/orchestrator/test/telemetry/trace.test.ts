// The spans' ids and table (ADR-0087): a run's ids come from its run id alone, every attribute has
// a name that no other one extends, and `checkSpan` finds what a span holds outside its row.

import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  answerOf,
  boundText,
  callOf,
  checkSpan,
  EFFECT_ERROR_OUTCOMES,
  isErrorSpan,
  MAX_ATTRIBUTE_CHARS,
  modelParts,
  RUN_ERROR_STATUSES,
  SPAN_BY_KIND,
  spanAttributes,
  spanIdOf,
  spanKey,
  spanName,
  SPANS,
  turnKeyOf,
  type Span,
  type SpanKind,
} from "../../src/telemetry/trace.ts";
import { traceIdOf } from "../../src/turns/trace-id.ts";
import { EFFECT_OUTCOMES } from "../../src/telemetry/metrics.ts";
import { ENDED_STATUSES } from "../../src/runs/run-list.ts";

const RUN = "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";

test("a UUID run id gives its own 32 hex digits as the trace id", () => {
  assert.equal(traceIdOf(RUN), "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a");
  assert.equal(traceIdOf(RUN.toUpperCase()), "0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a");
});

test("another run id gives the first 16 bytes of its SHA-256, the same each time", () => {
  const id = traceIdOf("run-1");
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(id, traceIdOf("run-1"));
  assert.notEqual(id, traceIdOf("run-2"));
  // The SHA-256 of "run-1", cut to 16 bytes.
  assert.equal(id, createHash("sha256").update("run-1").digest("hex").slice(0, 32));
});

test("no id is all zeros", () => {
  assert.equal(traceIdOf("00000000-0000-0000-0000-000000000000"), "00000000000000000000000000000001");
  assert.match(spanIdOf("run-1", "run"), /^(?!0+$)[0-9a-f]{16}$/);
});

test("a span id comes from the run id, the kind and the key, and the same parts give the same id", () => {
  const effect = spanIdOf(RUN, "effect", "effect-1");
  assert.match(effect, /^[0-9a-f]{16}$/);
  assert.equal(effect, spanIdOf(RUN, "effect", "effect-1"));
  assert.notEqual(effect, spanIdOf(RUN, "effect", "effect-2"));
  assert.notEqual(effect, spanIdOf(RUN, "gate", "effect-1"));
  assert.notEqual(effect, spanIdOf("other-run", "effect", "effect-1"));
  assert.equal(spanIdOf(RUN, "run"), spanIdOf(RUN, "run", ""));
  assert.equal(spanKey("approve", 1765792800000), "approve 1765792800000");
  assert.equal(spanKey("ws", undefined), "ws ");
  assert.equal(turnKeyOf({ turnId: "t-1", key: "run/coder", startedAt: 5 }), "t-1");
  assert.equal(turnKeyOf({ key: "run/coder", startedAt: 5 }), "run/coder 5");
});

test("SPANS has one row for each kind, and each row names its feeds", () => {
  const kinds: SpanKind[] = [
    "run",
    "turn",
    "tool",
    "pick",
    "incident",
    "gate",
    "effect",
    "workspace-start",
    "placing",
    "function-wait",
    "program",
    "call",
  ];
  assert.deepEqual(
    SPANS.map((d) => d.kind),
    kinds,
  );
  for (const def of SPANS) {
    assert.ok(def.from.length > 0, `${def.kind} has no feed`);
    assert.ok(def.help.length > 0 && def.start.length > 0 && def.end.length > 0 && def.key.length > 0);
    assert.equal(def.parent === undefined, def.kind === "run", `only the run is a root: ${def.kind}`);
    assert.equal(SPAN_BY_KIND[def.kind], def);
  }
});

test("every attribute name is jr2.*, gen_ai.* or error.type, and no name extends another with a dot", () => {
  const names = new Set<string>();
  for (const def of SPANS) {
    const own = def.attributes.map((a) => a.name);
    assert.equal(new Set(own).size, own.length, `${def.kind} names an attribute twice`);
    for (const a of def.attributes) names.add(a.name);
    for (const e of def.events) for (const a of e.attributes) names.add(a.name);
  }
  for (const name of names) {
    assert.match(name, /^(jr2\.[a-z_.]+|gen_ai\.[a-z_.]+|error\.type)$/, name);
    for (const other of names) assert.ok(!other.startsWith(`${name}.`), `${name} is the prefix of ${other}`);
  }
  // The GenAI names are on a Turn's span only.
  for (const def of SPANS) {
    if (def.kind === "turn") continue;
    assert.ok(!def.attributes.some((a) => a.name.startsWith("gen_ai.")), `${def.kind} has a gen_ai name`);
  }
  // The same name has the same type on every span.
  const types = new Map<string, string>();
  for (const def of SPANS) {
    for (const a of [...def.attributes, ...def.events.flatMap((e) => e.attributes)]) {
      assert.equal(types.get(a.name) ?? a.type, a.type, `${a.name} has two types`);
      types.set(a.name, a.type);
    }
  }
});

test("the status words are words of their lists", () => {
  for (const word of RUN_ERROR_STATUSES) assert.ok(ENDED_STATUSES.includes(word));
  for (const word of EFFECT_ERROR_OUTCOMES) assert.ok((EFFECT_OUTCOMES as readonly string[]).includes(word));
  assert.ok(!(EFFECT_ERROR_OUTCOMES as readonly string[]).includes("aborted"), "an aborted Effect is not an error");
});

const NAMES = { working: ["bash", "read"], menu: ["done", "ask"], mcp: ["docs"] };

test("a kept entry's kind names a tool, a pick, `tool other`, or no span", () => {
  assert.deepEqual(callOf("bash", NAMES, "coder"), { span: "tool", name: "bash" });
  assert.deepEqual(callOf("docs/search", NAMES, "coder"), { span: "tool", name: "docs/search" });
  assert.deepEqual(callOf("done", NAMES, "coder"), { span: "pick", name: "done" });
  assert.deepEqual(callOf("done", NAMES, "chart"), { span: "pick", name: "chart" });
  // A name the model made up, an unknown server, a tool part that is not a name: `other`.
  assert.deepEqual(callOf("rm -rf /", NAMES, "coder"), { span: "tool", name: "other" });
  assert.deepEqual(callOf("evil/search", NAMES, "coder"), { span: "tool", name: "other" });
  assert.deepEqual(callOf("docs/a b", NAMES, "coder"), { span: "tool", name: "other" });
  for (const kind of ["prompt", "text", "thinking", "compacted", "thinking level", "guest harness", "line", "cut"]) {
    assert.equal(callOf(kind, NAMES, "coder"), undefined, kind);
  }
  assert.equal(callOf("done answer", NAMES, "coder"), undefined);
  assert.equal(callOf("done error", NAMES, "coder"), undefined);
  assert.equal(answerOf("done answer"), "done");
  assert.equal(answerOf("done error"), "done");
  assert.equal(answerOf("bash"), undefined);
});

test("a model specifier splits at its first slash", () => {
  assert.deepEqual(modelParts("anthropic/claude-sonnet-5-5"), { provider: "anthropic", model: "claude-sonnet-5-5" });
  assert.deepEqual(modelParts("openrouter/qwen/qwen4"), { provider: "openrouter", model: "qwen/qwen4" });
  assert.deepEqual(modelParts("local"), { model: "local" });
});

test("a span's name holds its label value, bounded", () => {
  assert.equal(spanName("turn", "coder"), "turn coder");
  assert.equal(spanName("placing"), "placing");
  assert.equal(spanName("workspace-start", "ignored"), "workspace start");
  assert.equal(spanName("gate", ""), "gate other");
  assert.equal(Array.from(spanName("run", "x".repeat(1000))).length, MAX_ATTRIBUTE_CHARS);
});

test("spanAttributes types each value by the table, bounds text, and leaves out what does not fit", () => {
  const attrs = spanAttributes(SPAN_BY_KIND.run.attributes, {
    "jr2.run.id": RUN,
    "jr2.workflow": "w".repeat(300),
    "jr2.run.status": "done",
    "jr2.usage.input_tokens": 12.6,
    "jr2.usage.cost_usd": Number.NaN,
    "jr2.usage.output_tokens": Number.POSITIVE_INFINITY,
    "jr2.usage.complete": true,
    "jr2.starter.run": undefined,
    "jr2.not.in.table": "x",
  });
  assert.deepEqual(attrs["jr2.run.id"], { type: "string", value: RUN });
  assert.equal((attrs["jr2.workflow"] as { value: string }).value.length, MAX_ATTRIBUTE_CHARS);
  assert.deepEqual(attrs["jr2.usage.input_tokens"], { type: "int", value: 13 });
  assert.deepEqual(attrs["jr2.usage.complete"], { type: "boolean", value: true });
  for (const absent of ["jr2.usage.cost_usd", "jr2.usage.output_tokens", "jr2.starter.run", "jr2.not.in.table"]) {
    assert.equal(attrs[absent], undefined, absent);
  }
  assert.equal(boundText("ab😀cd", 3), "ab😀");
});

function rootSpan(over: Partial<Span> = {}): Span {
  return {
    kind: "run",
    traceId: traceIdOf(RUN),
    spanId: spanIdOf(RUN, "run"),
    name: spanName("run", "ticket"),
    start: 1_000,
    end: 2_000,
    attributes: spanAttributes(SPAN_BY_KIND.run.attributes, {
      "jr2.run.id": RUN,
      "jr2.workflow": "ticket",
      "jr2.run.status": "failed",
      "jr2.usage.complete": true,
      "error.type": "failed",
    }),
    events: [
      {
        name: "state",
        at: 1_500,
        attributes: spanAttributes(SPAN_BY_KIND.run.events[0]!.attributes, { "jr2.state": "review" }),
      },
    ],
    droppedEvents: 0,
    links: [{ traceId: traceIdOf("run-0"), spanId: spanIdOf("run-0", "effect", "effect-1") }],
    ...over,
  };
}

test("checkSpan passes a span of its row and names each thing outside it", () => {
  assert.deepEqual(checkSpan(rootSpan()), []);
  assert.ok(isErrorSpan(rootSpan()));
  const text = { type: "string", value: "the conversation's text" } as const;
  const problems = checkSpan(
    rootSpan({
      parentSpanId: "0000000000000000",
      name: "turn ticket",
      start: 3_000,
      attributes: { ...rootSpan().attributes, "jr2.prompt": text, "jr2.usage.complete": text },
      events: [{ name: "steer", at: 1, attributes: {} }],
    }),
  );
  assert.deepEqual(problems, [
    'run "turn ticket": the root has a parent',
    'run "turn ticket": the name is not of the form run <workflow>',
    'run "turn ticket": the start is not at or before the end',
    'run "turn ticket": jr2.usage.complete is string, not boolean',
    'run "turn ticket": the attribute jr2.prompt is not in the table',
    'run "turn ticket": the event steer is not in the table',
  ]);
  const { ["jr2.run.id"]: _gone, ...noId } = rootSpan().attributes;
  void _gone;
  assert.deepEqual(checkSpan(rootSpan({ attributes: noId })), ['run "run ticket": the attribute jr2.run.id is absent']);
  const tool: Span = {
    kind: "tool",
    traceId: traceIdOf(RUN),
    spanId: spanIdOf(RUN, "tool", "entry-1"),
    name: spanName("tool", "bash"),
    start: 1_000,
    end: 1_000,
    attributes: spanAttributes(SPAN_BY_KIND.tool.attributes, { "jr2.tool.name": "bash" }),
    events: [],
    droppedEvents: 0,
    links: [],
  };
  assert.deepEqual(checkSpan(tool), ['tool "tool bash": no parent span id']);
  assert.deepEqual(checkSpan({ ...tool, parentSpanId: spanIdOf(RUN, "turn", "t-1") }), []);
  assert.deepEqual(checkSpan({ ...tool, parentSpanId: spanIdOf(RUN, "turn", "t-1"), links: rootSpan().links }), [
    'tool "tool bash": the row has no links',
  ]);
  assert.ok(!isErrorSpan(tool));
});
