// The @model tier's verdict on a run, and the two deliberate changes to a model's ledger (ADR-0066).
// `just e2e-model` runs `run` after the last scenario; a person runs `accept` and `anchor` through
// their recipes. Node strips the types; no build.
//
//   node features/lib/model-verdict.ts run --suite <id> --commit <sha> --clean <0|1> --scenarios-failed <0|1>
//   node features/lib/model-verdict.ts accept --reason <text>
//   node features/lib/model-verdict.ts anchor --endpoint <profile> --note <text>
//
// `anchor` reads the guest harness axis from `JR2_MODEL_GUEST_HARNESS`, as the tier does: the ledger
// of a guest harness is keyed apart (`model-guest.ts`).
//
// `run` judges the run's cells (those that its suite wrote) against the window of the committed
// ledger, prints the verdict, and appends the run to the ledger when it is accepted: a clean commit
// that did not move during the run, no failed scenario, and a total that the window does not call
// improbable. Otherwise it keeps the run in `features/.tmp/model-held-run.json`, with the reasons.
// `accept` appends the held run with a person's reason, if its tree was clean. `anchor` sets the
// anchor to the current window. Each change to the ledger is a file to commit.

import { execFileSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { guestHarnessOf, modelKeyOf } from "./model-guest.ts";
import type { Scorecard } from "./model-scorecard.ts";
import {
  CELL_P,
  type Cells,
  type Ledger,
  ledgerText,
  parseLedger,
  pText,
  reanchored,
  type Verdict,
  verdict,
  windowCells,
  withRun,
} from "./model-window.ts";

/** The `features/` folder. */
const HERE = new URL("../", import.meta.url);
const SCORECARD = fileURLToPath(new URL(".tmp/model-scorecard.json", HERE));
const HELD = fileURLToPath(new URL(".tmp/model-held-run.json", HERE));
const BASELINES = fileURLToPath(new URL("model-baselines/", HERE));

/** A run that the verdict did not roll in, kept for `accept`. */
export type HeldRun = { model: string; at: string; commit: string; clean: boolean; cells: Cells; reasons: string[] };

/** The facts of a run that decide whether it rolls in. */
export type RunFacts = {
  /** The tree was clean at the start, and HEAD at the end is the commit it started on. */
  clean: boolean;
  /** A scenario failed: a floor, or a step. */
  scenariosFailed: boolean;
};

/** Whether the run rolls into the window, and why not. A run of a tree that was not clean never
 * rolls in: its commit does not say what ran. */
export function decide(
  ledger: Ledger | undefined,
  cells: Cells,
  facts: RunFacts,
): { accepted: boolean; reasons: string[]; verdict?: Verdict } {
  const reasons: string[] = [];
  if (!facts.clean) reasons.push("the tree was not one clean commit for the whole run");
  if (facts.scenariosFailed) reasons.push("a scenario failed");
  if (Object.keys(cells).length === 0) reasons.push("the run wrote no cell");
  if (ledger === undefined) return { accepted: reasons.length === 0, reasons };
  const v = verdict(ledger, cells, reasons.length === 0);
  if (v.held)
    reasons.push(
      `its ${v.run.total.misses} misses are improbable under the window (${v.run.total.expected.toFixed(1)} expected, ${pText(v.run.total.p)})`,
    );
  return { accepted: reasons.length === 0, reasons, verdict: v };
}

/** The lines that a verdict prints, each opened by `verdict:`. */
export function verdictLines(model: string, commit: string, d: ReturnType<typeof decide>): string[] {
  const lines: string[] = [];
  const v = d.verdict;
  if (v) {
    const t = v.run.total;
    lines.push(
      `${model} run of ${commit.slice(0, 8)}: ${t.misses} misses, ${t.expected.toFixed(1)} expected under the window (${pText(t.p)})`,
    );
    for (const c of v.pointers)
      lines.push(
        `read first: ${c.cell} ${c.trials - c.misses}/${c.trials}, ${c.expected.toFixed(1)} misses expected (${pText(c.p)}, below ${CELL_P})`,
      );
    if (v.run.unjudged.length) lines.push(`no window yet: ${v.run.unjudged.join(", ")}`);
    if (v.drift.cells.length) {
      const dt = v.drift.total;
      lines.push(
        v.drifted
          ? `DRIFT: the window has ${dt.misses} misses where the anchor expects ${dt.expected.toFixed(1)} (${pText(dt.p)}); read the window's runs, then fix the cause or set a new anchor`
          : `the window against the anchor: ${dt.misses} misses, ${dt.expected.toFixed(1)} expected (${pText(dt.p)})`,
      );
    }
  } else lines.push(`${model}: no ledger yet; an accepted run starts one, with its cells as the anchor`);
  lines.push(
    d.accepted
      ? "ACCEPTED: rolled into the window; commit the ledger"
      : `HELD: not rolled in, because ${d.reasons.join("; ")}`,
  );
  return lines.map((l) => `verdict: ${l}`);
}

async function readLedger(model: string): Promise<Ledger | undefined> {
  const text = await readFile(`${BASELINES}${model}.json`, "utf8").catch(() => undefined);
  return text === undefined ? undefined : parseLedger(text);
}

const writeLedger = (model: string, ledger: Ledger) => writeFile(`${BASELINES}${model}.json`, ledgerText(ledger));

/** The cells that the suite wrote, and their model. Throws when they name more than one model. */
export function suiteCells(card: Scorecard, suite: string): { model?: string; cells: Cells } {
  const models = Object.entries(card).filter(([, cells]) => Object.values(cells).some((c) => c.suite === suite));
  if (models.length > 1) throw new Error(`the suite ${suite} wrote cells of ${models.map(([m]) => m).join(", ")}`);
  const [model, all] = models[0] ?? [];
  const cells: Cells = {};
  for (const [cell, c] of Object.entries(all ?? {}))
    if (c.suite === suite) cells[cell] = { passed: c.passed, trials: c.trials };
  return { model, cells };
}

async function run(args: Record<string, string | undefined>): Promise<void> {
  const suite = args.suite!;
  const card = JSON.parse(await readFile(SCORECARD, "utf8").catch(() => "{}")) as Scorecard;
  const { model, cells } = suiteCells(card, suite);
  if (model === undefined) {
    console.log("verdict: HELD: the run wrote no cell");
    return;
  }
  const head = git(["rev-parse", "HEAD"]);
  const clean = args.clean === "1" && head === args.commit && git(["status", "--porcelain"]) === "";
  const ledger = await readLedger(model);
  const d = decide(ledger, cells, { clean, scenariosFailed: args["scenarios-failed"] === "1" });
  for (const line of verdictLines(model, args.commit!, d)) console.log(line);
  const at = new Date().toISOString();
  if (d.accepted) {
    const entry = { at, commit: args.commit!, cells };
    await writeLedger(
      model,
      ledger === undefined
        ? { anchor: { at, note: `the first accepted run, of ${args.commit!.slice(0, 8)}`, cells }, runs: [entry] }
        : withRun(ledger, entry),
    );
    await unlink(HELD).catch(() => undefined);
  } else {
    const held: HeldRun = { model, at, commit: args.commit!, clean, cells, reasons: d.reasons };
    await writeFile(HELD, `${JSON.stringify(held, null, 2)}\n`);
    console.log(
      `verdict: the run is kept in ${HELD}; after reading it, \`just e2e-model-accept "<reason>"\` rolls it in`,
    );
  }
}

async function accept(args: Record<string, string | undefined>): Promise<void> {
  const reason = args.reason?.trim();
  if (!reason) throw new Error("accept needs --reason: why this held run belongs in the window");
  const held = JSON.parse(await readFile(HELD, "utf8")) as HeldRun;
  if (!held.clean)
    throw new Error(
      `the held run of ${held.commit.slice(0, 8)} was not of a clean commit: its commit does not say what ran`,
    );
  const ledger = await readLedger(held.model);
  const entry = { at: held.at, commit: held.commit, cells: held.cells, cleared: reason };
  await writeLedger(
    held.model,
    ledger === undefined
      ? {
          anchor: { at: held.at, note: `the first accepted run, of ${held.commit.slice(0, 8)}`, cells: held.cells },
          runs: [entry],
        }
      : withRun(ledger, entry),
  );
  await unlink(HELD);
  console.log(`verdict: ACCEPTED ${held.model} run of ${held.commit.slice(0, 8)} (${reason}); commit the ledger`);
}

async function anchor(args: Record<string, string | undefined>): Promise<void> {
  const note = args.note?.trim();
  if (!note) throw new Error("anchor needs --note: why the window becomes the anchor");
  const profile = JSON.parse(
    await readFile(fileURLToPath(new URL(`model-endpoints/${args.endpoint ?? "homelab"}.json`, HERE)), "utf8"),
  ) as { id: string; model: string };
  const model = modelKeyOf(profile, guestHarnessOf(process.env));
  const ledger = await readLedger(model);
  if (ledger === undefined || ledger.runs.length === 0) throw new Error(`${model} has no accepted run to anchor to`);
  const next = reanchored(ledger, new Date().toISOString(), note);
  await writeLedger(model, next);
  const cells = Object.entries(windowCells(ledger))
    .map(([c, n]) => `${c} ${n.passed}/${n.trials}`)
    .join(", ");
  console.log(`verdict: the anchor of ${model} is now the window (${cells}); commit the ledger`);
}

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: fileURLToPath(new URL("..", HERE)), encoding: "utf8" }).trim();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      suite: { type: "string" },
      commit: { type: "string" },
      clean: { type: "string" },
      "scenarios-failed": { type: "string" },
      reason: { type: "string" },
      note: { type: "string" },
      endpoint: { type: "string" },
    },
  });
  const commands: Record<string, (a: Record<string, string | undefined>) => Promise<void>> = { run, accept, anchor };
  const command = commands[positionals[0] ?? ""];
  if (command === undefined) {
    console.error("usage: model-verdict.ts run|accept|anchor …");
    process.exit(2);
  }
  await command(values as Record<string, string | undefined>).catch((err: Error) => {
    console.error(`verdict: error: ${err.message}`);
    process.exit(1);
  });
}
