// The Chart door's bounds (ADR-0070): what one Chart may cost the Orchestrator to admit, and what
// its refusal report may hold. A planner Agent's pick reaches the door with no token, and the door
// admits a Chart again at each restore of a parked run, so each check must stay linear in the text.
// Each Chart here is one that held the event loop for minutes or ended the process before its bound
// (the red-team validation of v0.12.0); each time bound is far above the bounded cost and far below
// the unbounded one, so a regression fails it.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { UnknownActorLogic } from "xstate";
import { admitChart, ChartRefusal, MAX_REPORT_LINE, MAX_REPORT_LINES } from "../../src/chart/chart.ts";
import {
  ChartSizeFault,
  jsonOver,
  MAX_CONTEXT_DEPTH,
  MAX_CONTEXT_SIZE,
  MAX_PATH_INDEX,
  nestsDeeper,
  resolveReferences,
} from "../../src/chart/references.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import { callOf, MAX_ATTRIBUTE_CHARS, spanName } from "../../src/telemetry/trace.ts";
import type { LentParts, OpenBodyDeclaration } from "../../src/authoring/open-body.ts";

const decl = (size = 65536): OpenBodyDeclaration => ({
  lends: { agents: ["coder"], guards: ["underLimit"] },
  allows: { models: ["stub/model"], workspace: ["none", "write"] },
  ceilings: { turns: 6, wallClock: "10m", transitions: 500, fanOut: 2, size },
});
const lent: LentParts = {
  actors: { coder: agent({ model: "stub/model", instructions: "You code." }) as unknown as UnknownActorLogic },
  guards: { underLimit: () => true },
  actions: {},
  delays: {},
};

/** The door's report and its time: `[]` when it admits. */
function door(text: string, size = 65536): { report: string[]; ms: number } {
  const t0 = performance.now();
  try {
    admitChart(text, decl(size), lent);
    return { report: [], ms: performance.now() - t0 };
  } catch (err) {
    assert.ok(err instanceof ChartRefusal, `not a ChartRefusal: ${String(err)}`);
    return { report: err.report, ms: performance.now() - t0 };
  }
}

const set = (state: string, path: string, from: string) =>
  `[[states.${state}.entry]]\ntype = "set"\npath = "${path}"\nfrom = "${from}"\n`;

// --- The dataflow check: linear in the writes, refused or admitted --------------------------------

/** K writes of `a` from a reference of itself, and one read below it: K^9 calls with no memo. */
const selfWrites = (k: number): string =>
  `initial = "a"\n[states.a]\n${set("a", "a", "{{context.a}}").repeat(k)}` +
  `[states.a.on.done]\ntarget = "b"\n[states.a.invoke]\nsrc = "coder"\n[states.a.invoke.input]\nprompt = "{{context.a.x}}"\n` +
  `[states.b]\ntype = "final"\n[events.done.input]\ntype = "object"\n`;

/** The form that the door admits: the last write supplies the read, so each restore admits it again. */
const admittedSelfWrites = (k: number): string =>
  `initial = "a"\n[context]\nb = 0\n[output]\nv = "{{context.a.x}}"\n[states.a]\n` +
  set("a", "a", "{{context.b}}") +
  set("a", "b", "{{context.b}}").repeat(k) +
  `[[states.a.entry]]\ntype = "set"\npath = "a.x"\nfrom = 1\n[states.a.after.540000]\ntarget = "z"\n[states.z]\ntype = "final"\n`;

test("rule 7: writes of a path from a reference of itself are checked in linear time, and still refused", () => {
  // With no memo, K=7 took 36 s and K=10 kept the event loop for 5 minutes.
  for (const k of [10, 200]) {
    const { report, ms } = door(selfWrites(k));
    assert.equal(report.length, 1, report.join("\n"));
    assert.match(report[0]!, /^states\.a\.invoke\.input: context\.a\.x is supplied by nothing/);
    assert.ok(ms < 2000, `K=${k}: ${Math.round(ms)} ms`);
  }
});

test("rule 7: the admitted form is admitted in linear time, so a restore of its parked run is fast", () => {
  // With no memo, K=12 held the event loop for 193 s at the door and past the liveness window at
  // each boot, because the restore admits the Chart again.
  for (const k of [12, 500]) {
    const { report, ms } = door(admittedSelfWrites(k));
    assert.deepEqual(report, []);
    assert.ok(ms < 2000, `K=${k}: ${Math.round(ms)} ms`);
  }
});

// --- The parts of one Chart, and the always-cycle check -------------------------------------------

test("the door refuses a Chart with more transitions, actions or invokes than one Chart may have", () => {
  const edges = (n: number) => `initial = "a"\n[states.a]\nalways = [${Array(n).fill(`"a"`).join(",")}]\n`;
  assert.deepEqual(door(edges(2001)).report, ["states: the Chart has 2001 transitions; at most 2000"]);
  const actions = (n: number) =>
    `initial = "a"\n[states.a]\ntype = "final"\n${'[[states.a.entry]]\ntype = "increment"\npath = "n"\n'.repeat(n)}`;
  assert.deepEqual(door(actions(2000), 1 << 20).report, []);
  assert.deepEqual(door(actions(2001), 1 << 20).report, ["states: the Chart has 2001 actions; at most 2000"]);
  const invokes = (n: number) =>
    `initial = "a"\n[states.a]\n${'[[states.a.invoke]]\nsrc = "coder"\n'.repeat(n)}[states.b]\ntype = "final"\n`;
  assert.deepEqual(door(invokes(2001), 1 << 20).report, ["states: the Chart has 2001 invokes; at most 2000"]);
});

test("rule 6: copies of one always edge are one step of the cycle check: one line, no quadratic cost", () => {
  // Edge by edge, 8 000 copies took 890 MiB and 5.9 s; 10 000 ended the process.
  const t0 = performance.now();
  const before = process.memoryUsage().rss;
  const { report } = door(
    `initial = "a"\n[states.b]\ntype = "final"\n[states.a]\nafter = { 5 = "b" }\nalways = [${Array(1999).fill(`"a"`).join(",")}]\n`,
  );
  assert.deepEqual(report, [
    "states.a.always.0: an `always` cycle (a -> a) has an unguarded edge; it would never end: guard every edge of it",
  ]);
  assert.ok(performance.now() - t0 < 2000, `${Math.round(performance.now() - t0)} ms`);
  assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024, "the check holds no edge-by-edge table");
});

test("rule 6: a dense graph of always edges over the most states is checked in a bounded time", () => {
  const states = 199;
  let text = `initial = "s0"\n`;
  for (let i = 0; i < states; i++) {
    const targets = Array.from({ length: 10 }, (_v, j) => `"s${(i * 7 + j * 13 + 1) % states}"`);
    text += `[states.s${i}]\nalways = [${targets.join(",")}]\n`;
  }
  const { report, ms } = door(text);
  assert.equal(report.length, MAX_REPORT_LINES);
  assert.match(report[0]!, /^states\.s0\.always\.0: an `always` cycle \(s0 -> .* -> s0\) has an unguarded edge/);
  assert.ok(ms < 3000, `${Math.round(ms)} ms`);
});

// --- A path that writes at an index ----------------------------------------------------------------

test("the door refuses a generic action's path with an index above the bound, and admits one at it", () => {
  const chart = (index: number) =>
    `initial = "a"\n[states.a]\ntype = "final"\n[[states.a.entry]]\ntype = "set"\npath = "a.${index}"\nfrom = 1\n`;
  assert.deepEqual(door(chart(MAX_PATH_INDEX)).report, []);
  assert.deepEqual(door(chart(100_000_000)).report, [
    `states.a.entry.0.path: "a.100000000" writes at index 100000000; a path that a generic action writes indexes a list at most at ${MAX_PATH_INDEX}`,
  ]);
});

test("jsonOver counts a list with holes by its length, and never visits the holes", () => {
  const holes: unknown[] = [];
  holes.length = 100_000_000;
  const t0 = performance.now();
  assert.equal(jsonOver({ a: holes }, MAX_CONTEXT_SIZE), true);
  assert.ok(performance.now() - t0 < 50, `${Math.round(performance.now() - t0)} ms`);
});

test("nestsDeeper measures at the bound, visits a shared object one time, and ends on a cycle", () => {
  const nested = (n: number): unknown => Array.from({ length: n }).reduce((v) => [v], "x");
  for (const known of [undefined, new WeakMap<object, number>()]) {
    assert.equal(nestsDeeper(nested(MAX_CONTEXT_DEPTH), MAX_CONTEXT_DEPTH, known), false);
    assert.equal(nestsDeeper(nested(MAX_CONTEXT_DEPTH + 1), MAX_CONTEXT_DEPTH, known), true);
    assert.equal(nestsDeeper(nested(50_000), MAX_CONTEXT_DEPTH, known), true);
  }
  // A part that is measured keeps its depth below a new parent.
  const known = new WeakMap<object, number>();
  const part = nested(3);
  assert.equal(nestsDeeper(part, 4, known), false);
  assert.equal(nestsDeeper([part], 4, known), false);
  assert.equal(nestsDeeper([[part]], 4, known), true);
  let shared: unknown = "x";
  for (let i = 0; i < 100; i++) shared = [shared, shared];
  assert.equal(nestsDeeper(shared, MAX_CONTEXT_DEPTH), false);
  const cycle: unknown[] = [];
  cycle.push(cycle);
  assert.equal(nestsDeeper(cycle, MAX_CONTEXT_DEPTH), true);
});

// --- The refusal report ---------------------------------------------------------------------------

test("the refusal report holds at most its lines, each cut, and counts the lines left out", () => {
  // Each bad target names every sibling state: 190 such lines under 150 states of long keys gave
  // a report of 200 MB for a Chart of 60 KB.
  const key = (i: number) => `s${String(i).padStart(3, "0")}${"x".repeat(146)}`;
  const siblings = Array.from({ length: 149 }, (_v, i) => `[states.${key(i + 1)}]\ntype="final"\n`).join("");
  const text = `initial = "a"\n[states.a]\nalways = [${Array(190).fill(`"z"`).join(",")}]\n${siblings}`;
  const { report, ms } = door(text);
  assert.equal(report.length, MAX_REPORT_LINES);
  assert.match(
    report[0]!,
    /^states\.a\.always\.0: target "z" resolves to no state; siblings: a, s001x+, .*, and \d+ more$/,
  );
  for (const line of report) assert.ok(line.length <= MAX_REPORT_LINE + 60, `a line of ${line.length}`);
  assert.equal(
    report.at(-1),
    `(chart): 141 more lines are not shown; a report shows at most ${MAX_REPORT_LINES}: correct these faults, then send the Chart again`,
  );
  assert.ok(report.join("\n").length < 64 * 1024);
  assert.ok(ms < 2000, `${Math.round(ms)} ms`);
});

test("a report line longer than the bound is cut, and says so", () => {
  const long = "x".repeat(MAX_REPORT_LINE * 3);
  const [line] = new ChartRefusal([long]).report;
  assert.equal(line, `${"x".repeat(MAX_REPORT_LINE)} (the line is cut at ${MAX_REPORT_LINE} characters)`);
  // A cut never splits a surrogate pair.
  const [emoji] = new ChartRefusal(["\u{1F600}".repeat(MAX_REPORT_LINE)]).report;
  assert.ok(emoji!.startsWith("\u{1F600}".repeat(MAX_REPORT_LINE)));
});

// --- What one interpolation makes -----------------------------------------------------------------

test("an interpolation that would make more than the context bound throws the size fault before it makes it", () => {
  const scope = { context: { a: "x".repeat(3 * 1024 * 1024) }, event: undefined, input: undefined };
  assert.throws(() => resolveReferences("{{context.a}}{{context.a}}", scope), ChartSizeFault);
  assert.equal((resolveReferences("{{context.a}}!", scope) as string).length, 3 * 1024 * 1024 + 1);
  // An object is measured before its JSON is made: shared references make 2^60 copies.
  let shared: unknown = ["x"];
  for (let i = 0; i < 60; i++) shared = [shared, shared];
  assert.throws(() => resolveReferences("v: {{context.s}}", { ...scope, context: { s: shared } }), ChartSizeFault);
});

test("the strings of one value together make at most the context bound: a list of copies throws before it makes them", () => {
  // Each string alone is under the bound; 200 of them made 400 MiB in one resolution, and a
  // Chart of 64 KiB holds thousands.
  const scope = { context: { a: "x".repeat(2 * 1024 * 1024) }, event: undefined, input: undefined };
  const before = process.memoryUsage().rss;
  const copies = Array.from({ length: 200 }, () => "y{{context.a}}");
  assert.throws(() => resolveReferences(copies, scope), ChartSizeFault);
  assert.throws(() => resolveReferences({ deep: { list: copies } }, scope), ChartSizeFault);
  assert.ok(process.memoryUsage().rss - before < 64 * 1024 * 1024, "the copies were never made");
  // A whole reference makes nothing new: many of them pass, and the size check of the write holds them.
  assert.equal((resolveReferences(Array(200).fill("{{context.a}}"), scope) as string[]).length, 200);
  assert.deepEqual(resolveReferences(["y{{context.a}}", "z"], scope), ["y" + scope.context.a, "z"]);
});

// --- What a planner names in a span (L-2) ---------------------------------------------------------

/** A Chart whose lent Agent's one pick is the event `name` (a TOML key, quoted). */
const pickChart = (name: string): string => {
  const key = JSON.stringify(name);
  return (
    `initial = "a"\n[states.a.invoke]\nsrc = "coder"\n[states.a.invoke.input]\nprompt = "go"\n` +
    `[states.a.on.${key}]\ntarget = "b"\n[states.b]\ntype = "final"\n[events.${key}.input]\ntype = "object"\n`
  );
};

/** The span name and the `jr2.tool.name` of a pick of `name` by a lent Agent whose Menu has it. */
const pickSpan = (name: string): { span: string; tool: string } => {
  const call = callOf(name, { working: [], menu: [name], mcp: [] }, "coder");
  assert.equal(call?.span, "pick");
  return { span: spanName("pick", call!.name), tool: call!.name };
};

test("L-2: the door admits an event name of letters, digits, '_' and '-' only, so a pick's span holds no other character", () => {
  for (const bad of ["a b", "a.b", 'a"b', "a\nb", "a\u0000b", "caf\u00e9", "a<b>", "a{b}", "a/b", "\u{1F600}"]) {
    const { report } = door(pickChart(bad));
    assert.ok(
      report.some((line) => line.includes('a event name is letters, digits, "_" and "-" only')),
      `${JSON.stringify(bad)}: ${report.join("\n")}`,
    );
  }
});

test("L-2: a pick's span name is bounded in length, and a legal event name of any length is admitted as it is", () => {
  // The door bounds the characters and not the length: a long name is legal, and the span bounds it.
  const long = "a".repeat(10_000);
  assert.deepEqual(door(pickChart(long)).report, []);
  const { span, tool } = pickSpan(long);
  assert.equal(Array.from(span).length, MAX_ATTRIBUTE_CHARS);
  assert.match(span, /^pick [A-Za-z0-9_-]+$/);
  assert.equal(Array.from(tool).length, MAX_ATTRIBUTE_CHARS);
});

test("L-2: a pick's span name is the legal event name, unchanged", () => {
  for (const name of ["done", "review_done-2", "X".repeat(MAX_ATTRIBUTE_CHARS - "pick ".length)]) {
    assert.deepEqual(door(pickChart(name)).report, [], name);
    assert.deepEqual(pickSpan(name), { span: `pick ${name}`, tool: name });
  }
});
