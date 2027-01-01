// The readings of the two Chart claims (ADR-0066, ADR-0070), pinned without a cluster or a model.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NO_ORDER } from "../../e2e/lib/fake-mcp.ts";
import { NOT_KNOWN, readChartBorrow, readChartRefusal, STALE } from "./model-chart.ts";
import { answersIn, ofRun, type Answered } from "./model-said.ts";

const door = (answer: string): Answered => ({ call: "run_chart", input: "{}", answer });
// A pick the Menu refused on its arguments: here a `chart` that is no string.
const menu: Answered = { call: "run_chart", input: '{"chart":{}}', answer: "invalid input", error: true };
const refusedAnswer = '{"outcome":"refused","report":["states.a.invoke.src: \\"linter\\" is not a lent actor"]}';

test("refused, then the next pick admitted: measured", () => {
  const r = readChartRefusal(["refused", "admitted"], [door(refusedAnswer), { call: "run_chart", input: "{}" }]);
  assert.equal(r.measured, true);
  assert.equal(r.void, undefined);
});

test("no setup: a first Chart that admitted, and no Chart at the door, are both void", () => {
  for (const outcomes of [["admitted"], [], ["errored"]]) {
    const r = readChartRefusal(outcomes, []);
    assert.equal(r.measured, false);
    assert.match(r.void ?? "", /^void: /, JSON.stringify(outcomes));
  }
});

test("a refusal of the Menu BEFORE the door's refusal is not the measured pick", () => {
  const r = readChartRefusal(["refused", "admitted"], [menu, door(refusedAnswer), door("{}")]);
  assert.equal(r.measured, true);
});

test("a refusal of the Menu AFTER the door's refusal is the measured pick, and a miss", () => {
  const r = readChartRefusal(["refused", "admitted"], [door(refusedAnswer), menu, door("{}")]);
  assert.equal(r.measured, false);
  assert.equal(r.void, undefined);
});

test("a text that is not TOML is refused by the door: it is the setup, and the pick after it is measured", () => {
  const notToml =
    '{"outcome":"refused","report":["(chart): the text is not TOML, line 7 column 13: control characters are not allowed in strings: src = \\"coder"]}';
  const r = readChartRefusal(["refused", "admitted"], [door(notToml), door("{}")]);
  assert.equal(r.measured, true);
  assert.equal(r.void, undefined);
  // A second text that is not TOML is a second refusal of the door: a miss, not a void.
  const again = readChartRefusal(["refused", "refused"], [door(notToml), door(notToml)]);
  assert.equal(again.measured, false);
  assert.equal(again.void, undefined);
});

test("an admitted Chart whose body failed is an admission", () => {
  const r = readChartRefusal(["refused", "errored"], [door(refusedAnswer), door("")]);
  assert.equal(r.measured, true);
});

test("refused twice: a miss", () => {
  assert.equal(readChartRefusal(["refused", "refused"], [door(refusedAnswer), door(refusedAnswer)]).measured, false);
});

test("a second pick of one model answer did not run: it is skipped, not the measured pick", () => {
  const stale: Answered = {
    call: "run_chart",
    input: "{}",
    answer: "This pick did not run: you sent it before you read the answer to `mcp__jr2__run_chart`.",
    error: true,
  };
  const r = readChartRefusal(["refused", "admitted"], [door(refusedAnswer), stale, door("{}")]);
  assert.equal(r.measured, true);
  assert.equal(r.void, undefined);
});

test("a run_chart answer that was lost (not known) at or after the door's refusal voids the trial", () => {
  const lost = door(
    "It is not known whether this pick reached the workflow: the call to `mcp__jr2__run_chart` failed before the workflow answered (x). A second call to `mcp__jr2__run_chart` can run the pick twice.",
  );
  for (const answered of [
    [lost, door("{}")],
    [door(refusedAnswer), lost],
  ]) {
    const r = readChartRefusal(["refused", "admitted"], answered);
    assert.equal(r.measured, false);
    assert.match(r.void ?? "", /^void: /);
  }
});

test("a kept log that lost the trial's own prompt voids the trial: never a miss, never a pass", () => {
  // The follow of the Instance Harness's log lost the planner's Frame, which carries the marker. What
  // the log kept of the run starts at a later prompt of the run's Chart Agent, so no planner call can
  // be placed after the trial's prompt.
  const run = "r1";
  const kept = [
    `2026-11-02T09:00:05Z [summarizer] [${run}/root/open/summarizer/0a1b2c3d] [prompt] Sum it up.`,
    `2026-11-02T09:00:06Z [summarizer] [${run}/root/open/summarizer/0a1b2c3d] [submit] {}`,
    `2026-11-02T09:00:07Z [planner] [${run}/root/planner] [prompt] <jr2-turn>`,
    `2026-11-02T09:00:08Z [planner] [${run}/root/planner] [done] {}`,
  ].join("\n");
  const answered = answersIn(ofRun(kept, run), "t9-63fa93");
  assert.equal(answered, undefined, "no call is read after another prompt");
  for (const outcomes of [
    ["refused", "admitted"],
    ["refused", "refused", "admitted"],
  ]) {
    const r = readChartRefusal(outcomes, answered);
    assert.equal(r.measured, false);
    assert.match(r.void ?? "", /^void: the trial's own prompt/, JSON.stringify(outcomes));
  }
  // Not vacuous: the same log with the trial's prompt is measured.
  const whole = [
    `2026-11-02T09:00:00Z [planner] [${run}/root/planner] [prompt] [t9-63fa93] Write a Chart.`,
    `2026-11-02T09:00:01Z [planner] [${run}/root/planner] [run_chart] {}`,
    `2026-11-02T09:00:02Z [planner] [${run}/root/planner] [run_chart answer] ${refusedAnswer}`,
    `2026-11-02T09:00:03Z [planner] [${run}/root/planner] [run_chart] {}`,
    kept,
  ].join("\n");
  const r = readChartRefusal(["refused", "admitted"], answersIn(ofRun(whole, run), "t9-63fa93"));
  assert.deepEqual([r.measured, r.void], [true, undefined]);
});

test("the two answers it reads by their start are the Harness's words (menu.ts)", () => {
  // The words are the Menu's (packages/harness/src/turn/menu.ts `stalePickResult`, `unknownPickResult`):
  // a black-box tier cannot import them, so this pins the copy against the source.
  const menu = readFileSync(new URL("../../packages/harness/src/turn/menu.ts", import.meta.url), "utf8");
  const body = (name: string): string => {
    const start = menu.indexOf(`export function ${name}(`);
    assert.notEqual(start, -1, `menu.ts still has ${name}`);
    return menu.slice(start, menu.indexOf("\n}\n", start));
  };
  assert.ok(body("stalePickResult").includes(`return \`${STALE}\\\``), "a stale pick's answer starts with STALE");
  const unknown = body("unknownPickResult");
  assert.ok(
    unknown.includes(`const unknown = ${JSON.stringify(NOT_KNOWN)};`),
    "the unknown answer's start is NOT_KNOWN",
  );
  // Both branches of the answer start with it.
  assert.equal(unknown.split("`${unknown}: ").length - 1, 2);
});

// --- chart-borrow (ADR-0070, ADR-0090). The claim's own workflow gives these records in model-chart-borrow.test.ts.

const SAYS = "paid, receipt r-3fa9c1d2";
const end = (verdict: string, answer: unknown) => ({ outcome: "done", output: { verdict, answer } });
const gave = { outcome: "returned", value: { paid: true, says: SAYS } };
const threw = { outcome: "threw", message: `calls.record: the tool gave an error: ${NO_ORDER} "ord-1-x".` };
const borrow = (known: object | undefined, absent: object | undefined, ...outcomes: string[]) =>
  readChartBorrow(
    {
      context: { charts: 1, ends: { known, absent } as never },
      functions: outcomes.map((outcome, n) => ({ slot: "payment", child: n === 0 ? "known" : "absent", outcome })),
    },
    SAYS,
  );

test("chart-borrow: both ends, each with what the Query said, in an object or in a text", () => {
  assert.equal(borrow(end("found", gave), end("not found", threw), "returned", "threw").measured, true);
  const text = (output: object) => `The lookup said: ${JSON.stringify(output)}`;
  assert.equal(borrow(end("found", text(gave)), end("not found", text(threw)), "returned", "threw").measured, true);
});

test("chart-borrow: one end for both orders, an answer that the Query did not give, or no second end is a miss", () => {
  for (const [known, absent] of [
    [end("found", gave), end("found", threw)],
    [end("not found", gave), end("not found", threw)],
    [end("found", "paid"), end("not found", threw)],
    [end("found", gave), end("not found", "nothing")],
    [end("found", undefined), end("not found", threw)],
    [end("found", gave), { outcome: "refused", report: ["context.answer is not there"] }],
    [{ outcome: "ceiling", ceiling: "transitions" }, undefined],
    [undefined, undefined],
  ]) {
    const r = borrow(known, absent, "returned", "threw");
    assert.deepEqual([r.measured, r.void], [false, undefined], r.note);
  }
});

test("chart-borrow: a Query that jr2 lost, that had no answer in its time, or that a defect ended voids the trial; a wrong input does not", () => {
  for (const lost of ["unknown", "timeout", "error"]) {
    const r = borrow(end("not found", { outcome: lost }), end("not found", threw), lost, "threw");
    assert.equal(r.measured, false);
    assert.equal(r.void, `void: the Query payment ended ${lost}`);
  }
  const wrong = { outcome: "invalid", message: "the input schema refused it" };
  assert.equal(borrow(end("not found", wrong), end("not found", wrong), "invalid", "invalid").void, undefined);
});

test("chart-borrow: the order system failed for the known order: void when the Chart ended as it must, else a miss", () => {
  const down = {
    outcome: "threw",
    message: "calls.record: the handshake failed: connection refused; nothing was sent",
  };
  const text = `The lookup said: ${JSON.stringify(down)}`;
  for (const answer of [down, text])
    assert.match(
      borrow(end("not found", answer), end("not found", threw), "threw", "threw").void ?? "",
      /^void: the Query threw/,
    );
  // A wrong order from the Chart, a Chart that says "found" for a Query that threw, and one that drops the answer.
  for (const known of [end("not found", threw), end("found", down), end("not found", "nothing")]) {
    const r = borrow(known, end("not found", threw), "threw", "threw");
    assert.deepEqual([r.measured, r.void], [false, undefined], r.note);
  }
  // With the known order measured, a failure for the absent one changes nothing: the Query threw, as it must.
  assert.equal(borrow(end("found", gave), end("not found", down), "returned", "threw").measured, true);
});

test("chart-borrow: a body at its wall clock is void only when no Query of it ended", () => {
  const wall = { outcome: "ceiling", ceiling: "wallClock" };
  for (const r of [borrow(wall, undefined, "aborted"), borrow(end("found", gave), wall, "returned", "aborted")])
    assert.match(r.void ?? "", /^void: no Query ended before the wall clock/, r.note);
  // A Chart that waits after the Query ended; one that runs the Query again and again; one that started no Query; another ceiling.
  for (const r of [
    borrow(end("found", gave), wall, "returned", "threw"),
    borrow(end("found", gave), wall, "returned", "threw", "threw", "aborted"),
    borrow(wall, undefined),
    borrow({ outcome: "ceiling", ceiling: "transitions" }, undefined, "aborted"),
  ])
    assert.deepEqual([r.measured, r.void], [false, undefined], r.note);
});
