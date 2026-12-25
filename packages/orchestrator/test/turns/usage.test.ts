// The Usage of a run (ADR-0087): the check of a Settlement's `usage`, the key rule, the count by
// Agent and model with its bound, the Submissions that are not known, the open reads, and the view.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkUsage,
  closeRead,
  countUnknown,
  countUsage,
  hasCounted,
  MAX_BY_MODEL_KEYS,
  MAX_OPEN_READS,
  MAX_USAGE_NAME_BYTES,
  MAX_USAGE_ROWS,
  openRead,
  readUsage,
  restoreOpen,
  usageComplete,
  usageCost,
  usageKey,
  usageView,
  type ModelUsage,
  type UsageRecord,
} from "../../src/turns/usage.ts";
import { OTHER_MODEL } from "@jr2/agent-protocol/wire";

const u = (input: number, output: number, cost: number, cacheRead = 0, cacheWrite = 0): ModelUsage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cost,
});
const ZERO = u(0, 0, 0);
const coder = { agent: "coder", model: "anthropic/claude-sonnet-5-5" };

/** A cost compared as a number with a tolerance: a sum of floats depends on its order. */
const near = (actual: number | undefined, expected: number) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-12, `${actual} is not near ${expected}`);

test("checkUsage keeps a usage whose numbers are finite and 0 or more, and refuses a bad one as a whole", () => {
  assert.deepEqual(checkUsage(undefined), { ok: true });
  assert.deepEqual(checkUsage({ ...u(1, 2, 0.5), extra: "x" }), { ok: true, usage: u(1, 2, 0.5) });
  assert.deepEqual(checkUsage(ZERO), { ok: true, usage: ZERO });
  for (const [raw, reason] of [
    [null, "usage"],
    ["1", "usage"],
    [[1], "usage"],
    [{ ...ZERO, input: -1 }, "usage.input"],
    [{ ...ZERO, output: Number.NaN }, "usage.output"],
    [{ ...ZERO, cost: Number.POSITIVE_INFINITY }, "usage.cost"],
    [{ ...ZERO, cacheRead: "3" }, "usage.cacheRead"],
    [{ input: 1, output: 1, cacheRead: 0, cost: 0 }, "usage.cacheWrite"],
    [{ ...ZERO, byModel: [] }, "usage.byModel"],
    [{ ...ZERO, byModel: { "a/b": { ...ZERO, cost: -1 } } }, "usage.byModel"],
    [{ ...ZERO, byModel: { "": ZERO } }, "usage.byModel"],
    [{ ...ZERO, byModel: { [`a/${"m".repeat(MAX_USAGE_NAME_BYTES)}`]: ZERO } }, "usage.byModel"],
    [
      {
        ...ZERO,
        byModel: Object.fromEntries(Array.from({ length: MAX_BY_MODEL_KEYS + 1 }, (_, i) => [`a/${i}`, ZERO])),
      },
      "usage.byModel",
    ],
  ] as const) {
    assert.deepEqual(checkUsage(raw), { ok: false, reason }, JSON.stringify(raw));
  }
  // At the bounds, and an entry's extra field left out.
  const eight = Object.fromEntries(Array.from({ length: MAX_BY_MODEL_KEYS }, (_, i) => [`a/${i}`, u(i, 0, 0)]));
  assert.deepEqual(checkUsage({ ...ZERO, byModel: eight }), { ok: true, usage: { ...ZERO, byModel: eight } });
  const long = `a/${"m".repeat(MAX_USAGE_NAME_BYTES - 2)}`;
  assert.deepEqual(checkUsage({ ...ZERO, byModel: { [long]: { ...ZERO, x: 1 } } }), {
    ok: true,
    usage: { ...ZERO, byModel: { [long]: ZERO } },
  });
  // An empty byModel is left out, so the fields count.
  assert.deepEqual(checkUsage({ ...u(1, 1, 1), byModel: {} }), { ok: true, usage: u(1, 1, 1) });
});

test("usageKey keeps a key on the provider of the admission's model, else other", () => {
  const admitted = "anthropic/claude-sonnet-5-5";
  assert.equal(usageKey("anthropic/claude-haiku-5-5", admitted), "anthropic/claude-haiku-5-5");
  assert.equal(usageKey(admitted, admitted), admitted);
  assert.equal(usageKey("openai/gpt-x", admitted), OTHER_MODEL);
  assert.equal(usageKey("claude-haiku-5-5", admitted), OTHER_MODEL);
  assert.equal(usageKey("anthropic/", admitted), OTHER_MODEL);
  assert.equal(usageKey("other", admitted), OTHER_MODEL);
  assert.equal(usageKey("anthropic/x", undefined), OTHER_MODEL);
  assert.equal(usageKey("anthropic/x", "no-slash"), OTHER_MODEL);
  // A provider's own id can have a slash after the first: the provider is the part before it.
  assert.equal(usageKey("vllm/Qwen/Qwen3-32B", "vllm/Qwen/Qwen4"), "vllm/Qwen/Qwen3-32B");
});

test("countUsage adds a Submission by Agent and model; with no byModel it goes under the admission's model", () => {
  let record = countUsage(undefined, coder, u(100, 10, 0.00045));
  record = countUsage(record, coder, u(50, 5, 0.0002, 7, 3));
  record = countUsage(record, { agent: "reviewer", model: coder.model }, ZERO);
  assert.deepEqual(
    record.rows.map(({ cost: _c, ...r }) => r),
    [
      { agent: "coder", model: coder.model, input: 150, output: 15, cacheRead: 7, cacheWrite: 3, submissions: 2 },
      { agent: "reviewer", model: coder.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, submissions: 1 },
    ],
  );
  near(record.rows[0]!.cost, 0.00065);
  assert.equal(record.unknown, 0);
  // An admission with no model specifier puts the fields under other.
  assert.deepEqual(countUsage(undefined, { agent: "a" }, u(1, 1, 0)).rows[0]!.model, OTHER_MODEL);
});

test("countUsage reads only byModel when it is present, and adds each key that becomes other to one row", () => {
  const record = countUsage(undefined, coder, {
    // The fields are not read when byModel is present: these are not its sum.
    ...u(9999, 9999, 99),
    byModel: {
      "anthropic/claude-sonnet-5-5": u(100, 10, 1),
      "anthropic/claude-haiku-5-5": u(20, 2, 0.1),
      "openai/gpt-x": u(5, 1, 0.5),
      "made-up": u(1, 1, 0.25),
    },
  });
  assert.deepEqual(
    record.rows.map((r) => [r.model, r.input, r.output, r.submissions]),
    [
      ["anthropic/claude-sonnet-5-5", 100, 10, 1],
      ["anthropic/claude-haiku-5-5", 20, 2, 1],
      [OTHER_MODEL, 6, 2, 1],
    ],
  );
  near(record.rows[2]!.cost, 0.75);
  const view = usageView(record)!;
  assert.equal(view.input, 126);
  near(view.cost, 1.85);
});

test("countUsage counts an absent, a bad or an overflowing usage as not known", () => {
  assert.equal(countUsage(undefined, coder, undefined).unknown, 1);
  assert.equal(countUsage(undefined, coder, { ...ZERO, input: -5 }).unknown, 1);
  const big = countUsage(undefined, coder, u(Number.MAX_VALUE, 0, 0));
  const over = countUsage(big, coder, u(Number.MAX_VALUE, 0, 0));
  assert.equal(over.unknown, 1);
  assert.equal(over.rows[0]!.input, Number.MAX_VALUE);
  // Two rows, each finite, whose sum is not: the second counts as not known, and the view is finite.
  const other = countUsage(big, { agent: "tester", model: coder.model }, u(Number.MAX_VALUE, 0, Number.MAX_VALUE));
  assert.deepEqual({ rows: other.rows.length, unknown: other.unknown }, { rows: 1, unknown: 1 });
  assert.equal(usageView(other)!.input, Number.MAX_VALUE);
  assert.equal(usageView(other)!.complete, false);
  assert.deepEqual(countUnknown(countUnknown(undefined)), { rows: [], unknown: 2 });
  // A name past the bound is cut; a name is data and is kept as it is otherwise.
  const name = countUsage(undefined, { agent: "é".repeat(MAX_USAGE_NAME_BYTES), model: coder.model }, ZERO);
  assert.equal(new TextEncoder().encode(name.rows[0]!.agent).length, MAX_USAGE_NAME_BYTES);
  assert.equal(countUsage(undefined, { agent: "‮evil", model: coder.model }, ZERO).rows[0]!.agent, "‮evil");
});

test("past MAX_USAGE_ROWS rows, a new row's Usage goes to rest; an existing row still counts", () => {
  let record: UsageRecord | undefined;
  for (let i = 0; i < MAX_USAGE_ROWS; i++)
    record = countUsage(record, { agent: `a${i}`, model: coder.model }, u(1, 0, 0));
  record = countUsage(record, { agent: "late", model: coder.model }, u(10, 0, 1));
  record = countUsage(
    record,
    { agent: "late2", model: coder.model },
    {
      ...u(0, 0, 0),
      byModel: { [coder.model]: u(5, 0, 0), "anthropic/other-model": u(5, 0, 0) },
    },
  );
  record = countUsage(record, { agent: "a0", model: coder.model }, u(1, 0, 0));
  assert.equal(record!.rows.length, MAX_USAGE_ROWS);
  assert.equal(record!.rows[0]!.input, 2);
  // One Submission on two models past the bound adds 1 to rest's count.
  assert.deepEqual(record!.rest, { ...u(20, 0, 1), submissions: 2 });
  // A slot can have the name `other`: it is a row, not the rest.
  const other = countUsage(undefined, { agent: "other", model: coder.model }, ZERO);
  assert.equal(other.rest, undefined);
  const view = usageView(record)!;
  assert.equal(view.input, MAX_USAGE_ROWS + 1 + 20);
  assert.deepEqual(view.rest, { ...u(20, 0, 1), submissions: 2 });
  assert.equal(view.by.length, MAX_USAGE_ROWS);
});

test("the open reads: add with a bound, remove, and a restore counts each one still open as not known", () => {
  const read = { key: "run-1/coder", submissionId: "s1" };
  let { record, opened } = openRead(undefined, read);
  assert.ok(opened);
  assert.deepEqual(record.open, [read]);
  assert.equal(usageComplete(record), false);
  // Adding it again changes nothing.
  assert.deepEqual(openRead(record, read).record, record);
  // The save that counts it removes it.
  const counted = closeRead(countUsage(record, coder, u(1, 1, 0)), read)!;
  assert.equal(counted.open, undefined);
  assert.ok(usageComplete(counted));
  assert.deepEqual(closeRead(counted, read), counted);
  assert.equal(closeRead(undefined, read), undefined);
  // At the bound, a read counts as not known at once.
  let full: UsageRecord | undefined;
  for (let i = 0; i < MAX_OPEN_READS; i++) full = openRead(full, { key: "k", submissionId: `s${i}` }).record;
  ({ record, opened } = openRead(full, { key: "k", submissionId: "late" }));
  assert.equal(opened, false);
  assert.equal(record.open!.length, MAX_OPEN_READS);
  assert.equal(record.unknown, 1);
  // A restore: each read still open is not known.
  const restored = restoreOpen(record)!;
  assert.equal(restored.open, undefined);
  assert.equal(restored.unknown, MAX_OPEN_READS + 1);
  assert.equal(restoreOpen(undefined), undefined);
  assert.deepEqual(restoreOpen(counted), counted);
});

test("the view: none with nothing counted, not known or open; complete only with none not known and none open", () => {
  assert.equal(usageView(undefined), undefined);
  assert.equal(usageView({ rows: [], unknown: 0 }), undefined);
  assert.deepEqual(usageCost(undefined), {});
  // A counted Submission of cost 0 is a view and a cost.
  const zero = countUsage(undefined, coder, ZERO);
  assert.ok(hasCounted(zero));
  assert.deepEqual(usageView(zero), {
    ...ZERO,
    complete: true,
    by: [{ ...coder, ...ZERO, submissions: 1 }],
  });
  assert.deepEqual(usageCost(zero), { cost: 0 });
  // Only not known: a view with no rows, and no cost.
  const lost = countUnknown(undefined);
  assert.deepEqual(usageView(lost), { ...ZERO, complete: false, unknown: 1, by: [] });
  assert.deepEqual(usageCost(lost), { costComplete: false });
  // Only open: not complete.
  const open = openRead(undefined, { key: "k", submissionId: "s" }).record;
  assert.deepEqual(usageView(open), { ...ZERO, complete: false, by: [] });
  // Counted and not known.
  const both = countUnknown(countUsage(undefined, coder, u(100, 10, 0.00045)));
  const view = usageView(both)!;
  assert.equal(view.complete, false);
  assert.equal(view.unknown, 1);
  const cost = usageCost(both);
  near(cost.cost, 0.00045);
  assert.equal(cost.costComplete, false);
});

test("readUsage reads a saved record as far as it is in its shape, and no function throws on data", () => {
  assert.equal(readUsage(undefined), undefined);
  assert.equal(readUsage("x"), undefined);
  assert.deepEqual(readUsage({}), { rows: [], unknown: 0 });
  const odd = {
    rows: [{ ...coder, ...ZERO, submissions: 1, extra: 1 }, { agent: 1 }, null, { ...coder, ...ZERO, submissions: -1 }],
    rest: { ...ZERO },
    unknown: -2,
    open: [{ key: "k", submissionId: "s" }, { key: 1 }],
  };
  assert.deepEqual(readUsage(odd), {
    rows: [{ ...coder, ...ZERO, submissions: 1 }],
    unknown: 0,
    open: [{ key: "k", submissionId: "s" }],
  });
  const bad = odd as unknown as UsageRecord;
  for (const f of [
    () => countUsage(bad, coder, u(1, 1, 1)),
    () => countUsage(bad, { agent: 7 as unknown as string, model: 9 as unknown as string }, u(1, 1, 1)),
    () => countUsage(bad, coder, "junk" as unknown as ModelUsage),
    () => countUnknown(bad),
    () => openRead(bad, { key: "k", submissionId: "t" }),
    () => closeRead(bad, { key: "k", submissionId: "s" }),
    () => restoreOpen(bad),
    () => usageView(bad),
    () => usageCost(bad),
    () => usageView(42 as unknown as UsageRecord),
  ]) {
    assert.doesNotThrow(f);
  }
  // No function changes its input.
  const before = JSON.stringify(odd);
  countUsage(bad, coder, u(1, 1, 1));
  restoreOpen(bad);
  closeRead(bad, { key: "k", submissionId: "s" });
  assert.equal(JSON.stringify(odd), before);
});
