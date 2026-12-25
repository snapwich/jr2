// The rolling window of the @model tier (ADR-0066), pinned without a cluster: the window's sum, the
// predictive, the one test across cells, a cell's pointer, and the drift against the anchor.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CELL_P,
  type Cells,
  judge,
  type Ledger,
  ledgerText,
  missesPredictive,
  parseLedger,
  reanchored,
  TOTAL_P,
  verdict,
  WINDOW_RUNS,
  windowCells,
} from "./model-window.ts";

const tenOf = (passed: number) => ({ passed, trials: 10 });
const run = (cells: Cells, commit = "c") => ({ at: "2026-12-11T00:00:00Z", commit, cells });
const ledger = (runs: Cells[], anchor: Cells = {}): Ledger => ({
  anchor: { at: "2026-12-01T00:00:00Z", note: "test", cells: anchor },
  runs: runs.map((c, i) => run(c, `c${i}`)),
});

/** The cells of a tier like the home lab's: 20 claims of 10. */
const tier = (passed: (i: number) => number): Cells =>
  Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`claim-${i}/off`, tenOf(passed(i))]));

test("the window sums each cell's last WINDOW_RUNS runs, and a cell that no run has takes the anchor's", () => {
  const runs = Array.from({ length: WINDOW_RUNS + 2 }, (_, i) => ({ a: tenOf(i === 0 ? 0 : 10) }));
  const l = ledger(runs, { a: tenOf(3), b: tenOf(7) });
  assert.deepEqual(windowCells(l), { a: { passed: 50, trials: 50 }, b: tenOf(7) }, "the oldest runs left the window");
  assert.deepEqual(windowCells(ledger([], { a: tenOf(9) })), { a: tenOf(9) }, "no run: the anchor");
  // A cell that a run lacks keeps the runs that have it, as far back as the window reaches.
  assert.deepEqual(windowCells(ledger([{ a: tenOf(8) }, { b: tenOf(10) }])), { a: tenOf(8), b: tenOf(10) });
});

test("the predictive sums to 1, and a small reference is wide where a large one is narrow", () => {
  for (const ref of [tenOf(10), tenOf(9), { passed: 50, trials: 50 }, { passed: 0, trials: 10 }]) {
    const sum = missesPredictive(ref, 10).reduce((s, p) => s + p, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `${JSON.stringify(ref)} sums to ${sum}`);
  }
  // P(at least one miss in 10) after 10/10 is ~0.29; after 50/50 it is ~0.09.
  const oneMiss = (ref: { passed: number; trials: number }) => 1 - missesPredictive(ref, 10)[0]!;
  assert.ok(Math.abs(oneMiss(tenOf(10)) - 0.2885) < 0.001, String(oneMiss(tenOf(10))));
  assert.ok(Math.abs(oneMiss({ passed: 50, trials: 50 }) - 0.0867) < 0.001);
});

test("one miss below a 10/10 baseline is not a regression; a run with many misses is, once the window is full", () => {
  const oneRun = tier(() => 10);
  const full = Object.fromEntries(Object.keys(oneRun).map((c) => [c, { passed: 50, trials: 50 }]));
  const oneMiss = judge(
    tier((i) => (i === 0 ? 9 : 10)),
    full,
  );
  assert.ok(oneMiss.total.p > TOTAL_P, `one miss in 200: ${oneMiss.total.p}`);
  assert.equal(oneMiss.total.misses, 1);
  const many = tier((i) => (i < 8 ? 8 : 10));
  assert.ok(judge(many, full).total.p < TOTAL_P, `16 misses in 200 against 50/50 cells: ${judge(many, full).total.p}`);
  // Against one run of 10/10 a cell's rate is not known well (the Jeffreys mean is 0.5 misses in
  // 11), so the same 16 misses are not yet improbable: one run of ten gives no rate.
  assert.ok(
    judge(many, oneRun).total.p > TOTAL_P,
    `16 misses in 200 against 10/10 cells: ${judge(many, oneRun).total.p}`,
  );
});

test("a cell's pointer needs more misses than chance allows across the tier, and the worst cell is first", () => {
  const reference: Cells = { a: { passed: 50, trials: 50 }, b: { passed: 50, trials: 50 } };
  const j = judge({ a: tenOf(7), b: tenOf(9) }, reference);
  assert.equal(j.cells[0]!.cell, "a", "the worst cell first");
  assert.ok(j.cells[0]!.p < CELL_P, `3 misses after 50/50: ${j.cells[0]!.p}`);
  assert.ok(j.cells[1]!.p > CELL_P, `1 miss after 50/50: ${j.cells[1]!.p}`);
  // Against a reference of one run of 10/10, 3 misses is not yet a pointer.
  assert.ok(judge({ a: tenOf(7) }, { a: tenOf(10) }).cells[0]!.p > CELL_P);
});

test("a cell with no reference, or no trials, is not judged and adds nothing to the total", () => {
  const j = judge({ a: tenOf(5), new: tenOf(0), none: { passed: 0, trials: 0 } }, { a: tenOf(10), none: tenOf(10) });
  assert.deepEqual(j.unjudged.sort(), ["new", "none"]);
  assert.equal(j.total.misses, 5);
});

test("the verdict holds an improbable run, points at its cell, and an accepted run can show the window's drift", () => {
  const full = tier(() => 10);
  const l = ledger([full, full, full, full], full);
  const quiet = verdict(
    l,
    tier((i) => (i === 3 ? 9 : 10)),
  );
  assert.equal(quiet.held, false);
  assert.deepEqual(quiet.pointers, []);
  assert.equal(quiet.drifted, false);

  const broken = verdict(
    l,
    tier((i) => (i === 3 ? 2 : 10)),
  );
  assert.equal(broken.held, true, "8 misses in one cell");
  assert.equal(broken.pointers[0]?.cell, "claim-3/off");

  // A slow slide: each run one or two misses more than the anchor, none improbable alone.
  // The anchor is a full window that was read: 50 of 50 in each cell.
  const slid = ledger(
    Array.from({ length: WINDOW_RUNS }, () => tier((i) => (i < 4 ? 8 : 10))),
    Object.fromEntries(Object.keys(tier(() => 10)).map((c) => [c, { passed: 50, trials: 50 }])),
  );
  const next = verdict(
    slid,
    tier((i) => (i < 4 ? 8 : 10)),
  );
  assert.equal(next.held, false, "the run agrees with its window");
  assert.equal(next.drifted, true, "the window has slid below the anchor");
});

test("an empty ledger judges against its anchor; a held run is not in the drift; a new anchor is the window", () => {
  const l = ledger(
    [],
    tier(() => 10),
  );
  const v = verdict(
    l,
    tier(() => 10),
  );
  assert.equal(v.held, false);
  assert.equal(v.drifted, false, "an accepted run of 10/10 agrees with its anchor");
  assert.deepEqual(
    verdict(
      l,
      tier(() => 10),
      false,
    ).drift.cells,
    [],
    "a run that is not accepted is not in the window",
  );
  const l2 = ledger(
    [tier(() => 9), tier(() => 9)],
    tier(() => 10),
  );
  assert.deepEqual(reanchored(l2, "now", "read").anchor.cells["claim-0/off"], { passed: 18, trials: 20 });
});

test("the ledger reads back as it is written, and a file that is not a ledger is refused with the reason", () => {
  const l = ledger([{ a: tenOf(9) }], { a: tenOf(10) });
  assert.deepEqual(parseLedger(ledgerText(l)), l);
  assert.throws(() => parseLedger(JSON.stringify({ a: tenOf(10) })), /no anchor/);
  assert.throws(
    () => parseLedger(JSON.stringify({ anchor: { cells: { a: { passed: 11, trials: 10 } } }, runs: [] })),
    /no anchor/,
  );
  assert.throws(() => parseLedger(JSON.stringify({ anchor: { cells: {} }, runs: [{ cells: {} }] })), /commit/);
});
