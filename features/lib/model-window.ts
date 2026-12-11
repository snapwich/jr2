// The @model tier's baseline as a rolling window (ADR-0066): the ledger of accepted runs per model,
// the window that it gives, and the tests that judge a run against the window and the window
// against its anchor. Pure, so a unit test pins each piece without a cluster.
//
// A cell's rate is never one run's count. The reference for a cell is the sum of its last
// WINDOW_RUNS accepted runs (or the anchor while the ledger has none), and a run is judged by how
// probable its misses are under that reference: the beta-binomial predictive with the Jeffreys
// prior, Beta(misses + 1/2, passes + 1/2). So a small reference is wide, and a 10/10 reference does
// not call one miss a regression.
//
// The primary signal is ONE test across the run's cells: the total of its misses against the
// distribution of the total that the reference predicts (each cell's predictive, convolved). A
// cell's own test has a threshold for many cells at once, and it only points at where to read.

/** A cell as the ledger and the scorecard count it: passes of trials. */
export type Count = { passed: number; trials: number };
export type Cells = Record<string, Count>;

/** One run in the ledger: the commit it ran on (with a clean tree), when, and its cells. A run
 * that the tests held is in the ledger only once a person cleared it, with the reason. */
export type LedgerRun = { at: string; commit: string; cells: Cells; cleared?: string };

/** The cells that the window is compared with, set by a deliberate commit, and why. */
export type Anchor = { at: string; note: string; cells: Cells };

/** One model's baseline file, `features/model-baselines/<id>--<model>.json`. */
export type Ledger = { anchor: Anchor; runs: LedgerRun[] };

/** How many accepted runs the window holds per cell: about 50 trials of a claim of 10. */
export const WINDOW_RUNS = 5;
/** The total test's threshold: a run whose misses are this improbable is held. */
export const TOTAL_P = 0.05;
/** A cell's threshold: about TOTAL_P over the tier's cells, so that a run of ~22 cells points at
 * one by chance about once in twenty runs. */
export const CELL_P = 0.002;

/** A ledger read from its text. Throws with the reason on a file that is not one. */
export function parseLedger(text: string): Ledger {
  const raw = JSON.parse(text) as Partial<Ledger>;
  const cellsOk = (c: unknown): c is Cells =>
    typeof c === "object" &&
    c !== null &&
    Object.values(c).every(
      (v) =>
        typeof v === "object" &&
        v !== null &&
        Number.isInteger((v as Count).passed) &&
        Number.isInteger((v as Count).trials) &&
        (v as Count).passed >= 0 &&
        (v as Count).passed <= (v as Count).trials,
    );
  if (typeof raw.anchor !== "object" || raw.anchor === null || !cellsOk(raw.anchor.cells))
    throw new Error("the ledger has no anchor with cells");
  if (!Array.isArray(raw.runs) || !raw.runs.every((r) => typeof r.commit === "string" && cellsOk(r.cells)))
    throw new Error("the ledger's runs are not a list of runs with a commit and cells");
  return raw as Ledger;
}

/** The ledger as it is written: two-space JSON, one final newline. */
export const ledgerText = (ledger: Ledger): string => `${JSON.stringify(ledger, null, 2)}\n`;

/** Each cell's window: the sum of its last `size` runs in the ledger that have it. A cell that no
 * run has yet takes the anchor's count. A cell in neither has no window. */
export function windowCells(ledger: Ledger, size = WINDOW_RUNS): Cells {
  const out: Cells = {};
  const seen: Record<string, number> = {};
  for (const run of [...ledger.runs].reverse()) {
    for (const [cell, c] of Object.entries(run.cells)) {
      if ((seen[cell] ?? 0) >= size) continue;
      seen[cell] = (seen[cell] ?? 0) + 1;
      const w = (out[cell] ??= { passed: 0, trials: 0 });
      w.passed += c.passed;
      w.trials += c.trials;
    }
  }
  for (const [cell, c] of Object.entries(ledger.anchor.cells)) if (out[cell] === undefined) out[cell] = { ...c };
  return out;
}

function lgamma(x: number): number {
  // Lanczos, g = 7: exact to ~1e-15 for the positive arguments used here.
  const g = [
    0.9999999999998099, 676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
    12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  const y = x - 1;
  let a = g[0]!;
  const t = y + 7.5;
  for (let i = 1; i < 9; i++) a += g[i]! / (y + i);
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(a);
}

const lbeta = (a: number, b: number) => lgamma(a) + lgamma(b) - lgamma(a + b);
const lchoose = (n: number, k: number) => lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1);

/** The predictive distribution of the misses in `n` new trials, given the reference `ref`:
 * beta-binomial with Beta(misses + 1/2, passes + 1/2). Index m is P(m misses). */
export function missesPredictive(ref: Count, n: number): number[] {
  const a = ref.trials - ref.passed + 0.5;
  const b = ref.passed + 0.5;
  const out: number[] = [];
  for (let m = 0; m <= n; m++) out.push(Math.exp(lchoose(n, m) + lbeta(m + a, n - m + b) - lbeta(a, b)));
  return out;
}

/** P(X >= k) for the distribution `pmf`. */
const atLeastP = (pmf: number[], k: number) =>
  Math.min(
    1,
    pmf.slice(Math.max(0, k)).reduce((s, p) => s + p, 0),
  );

/** One cell's test: its misses against the reference's predictive for its trials. */
export type CellJudgement = { cell: string; misses: number; trials: number; expected: number; p: number };

/** The judgement of a set of cells against a reference. `total` is the one test; `cells` is each
 * cell's own, worst first; `unjudged` are the cells with no reference or no trials. */
export type Judgement = {
  total: { misses: number; expected: number; p: number };
  cells: CellJudgement[];
  unjudged: string[];
};

/** Judge `run` against `reference`: each cell, and the total of the misses of every cell that has a
 * reference, against the convolution of the cells' predictives. */
export function judge(run: Cells, reference: Cells): Judgement {
  let total = [1];
  let misses = 0;
  let expected = 0;
  const cells: CellJudgement[] = [];
  const unjudged: string[] = [];
  for (const [cell, c] of Object.entries(run)) {
    const ref = reference[cell];
    if (ref === undefined || ref.trials === 0 || c.trials === 0) {
      unjudged.push(cell);
      continue;
    }
    const pmf = missesPredictive(ref, c.trials);
    const m = c.trials - c.passed;
    const e = pmf.reduce((s, p, i) => s + p * i, 0);
    cells.push({ cell, misses: m, trials: c.trials, expected: e, p: atLeastP(pmf, m) });
    misses += m;
    expected += e;
    const next = new Array<number>(total.length + pmf.length - 1).fill(0);
    for (let i = 0; i < total.length; i++) for (let j = 0; j < pmf.length; j++) next[i + j]! += total[i]! * pmf[j]!;
    total = next;
  }
  cells.sort((x, y) => x.p - y.p);
  return { total: { misses, expected, p: atLeastP(total, misses) }, cells, unjudged };
}

/** What the tier says of a run: held when its total is improbable under the window. `pointers` are
 * the cells below CELL_P, where to read first. `drift` judges the window (with this run, when it is
 * accepted) against the anchor: a slow slide that no one run shows. */
export type Verdict = {
  held: boolean;
  run: Judgement;
  pointers: CellJudgement[];
  drift: Judgement;
  drifted: boolean;
};

export function verdict(ledger: Ledger, run: Cells, accepted = true): Verdict {
  const judged = judge(run, windowCells(ledger));
  const held = judged.total.p < TOTAL_P;
  const after = accepted && !held ? withRun(ledger, { at: "", commit: "", cells: run }) : ledger;
  // Only the cells that the window has gained since the anchor are judged: an empty ledger has no drift.
  const window = after.runs.length === 0 ? {} : windowCells({ ...after, anchor: { ...after.anchor, cells: {} } });
  const drift = judge(window, ledger.anchor.cells);
  return {
    held,
    run: judged,
    pointers: judged.cells.filter((c) => c.p < CELL_P),
    drift,
    drifted: drift.total.p < TOTAL_P,
  };
}

/** The ledger with `run` appended. */
export const withRun = (ledger: Ledger, run: LedgerRun): Ledger => ({ ...ledger, runs: [...ledger.runs, run] });

/** The ledger with its anchor set to the current window, for a deliberate commit. */
export const reanchored = (ledger: Ledger, at: string, note: string): Ledger => ({
  ...ledger,
  anchor: { at, note, cells: windowCells(ledger) },
});

/** A probability as a line prints it. */
export const pText = (p: number): string => (p < 0.001 ? "p<0.001" : `p=${p.toFixed(3)}`);
