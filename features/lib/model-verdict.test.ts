// The verdict on a @model run (ADR-0066): which runs roll into the window, and what the verdict
// prints. Pure parts only: the CLI's git and file reads are not driven here.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Scorecard } from "./model-scorecard.ts";
import { decide, suiteCells, verdictLines } from "./model-verdict.ts";
import type { Cells, Ledger } from "./model-window.ts";

const cells: Cells = { "a/off": { passed: 10, trials: 10 }, "b/off": { passed: 9, trials: 10 } };
const ledger: Ledger = { anchor: { at: "t", note: "n", cells }, runs: [] };
const ok = { clean: true, scenariosFailed: false };

test("a clean run with no failed scenario and a probable total rolls in", () => {
  const d = decide(ledger, cells, ok);
  assert.equal(d.accepted, true);
  assert.deepEqual(d.reasons, []);
  assert.match(verdictLines("m", "0123456789", d).at(-1)!, /^verdict: ACCEPTED: rolled into the window/);
});

test("a run of a tree that was not clean, or with a failed scenario, is held, with each reason", () => {
  const d = decide(ledger, cells, { clean: false, scenariosFailed: true });
  assert.equal(d.accepted, false);
  assert.deepEqual(d.reasons, ["the tree was not one clean commit for the whole run", "a scenario failed"]);
  assert.match(verdictLines("m", "0123456789", d).at(-1)!, /^verdict: HELD: not rolled in, because the tree/);
});

test("an improbable total holds a clean run and names the misses", () => {
  const big: Ledger = {
    anchor: { at: "t", note: "n", cells: {} },
    runs: Array.from({ length: 5 }, (_, i) => ({
      at: "t",
      commit: `c${i}`,
      cells: { "a/off": { passed: 10, trials: 10 } },
    })),
  };
  const d = decide(big, { "a/off": { passed: 4, trials: 10 } }, ok);
  assert.equal(d.accepted, false);
  assert.match(d.reasons[0]!, /^its 6 misses are improbable under the window/);
  assert.ok(verdictLines("m", "c", d).some((l) => l.startsWith("verdict: read first: a/off 4/10")));
});

test("with no ledger, a clean run is accepted and starts one; a run that wrote no cell is held", () => {
  assert.equal(decide(undefined, cells, ok).accepted, true);
  assert.match(verdictLines("m", "c", decide(undefined, cells, ok))[0]!, /no ledger yet/);
  assert.deepEqual(decide(ledger, {}, ok).reasons, ["the run wrote no cell"]);
});

test("the verdict reads only the cells that its suite wrote", () => {
  const card: Scorecard = {
    m: {
      "a/off": { passed: 10, trials: 10, suite: "s2", at: "t" },
      "b/off": { passed: 3, trials: 10, suite: "s1", at: "t" },
      "c/off": { passed: 8, trials: 10, at: "t" },
    },
    other: { "a/off": { passed: 1, trials: 10, suite: "s1", at: "t" } },
  };
  assert.deepEqual(suiteCells(card, "s2"), { model: "m", cells: { "a/off": { passed: 10, trials: 10 } } });
  assert.deepEqual(suiteCells(card, "none"), { model: undefined, cells: {} });
  assert.throws(() => suiteCells(card, "s1"), /cells of m, other/);
});
