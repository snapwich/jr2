// Steps for a run's Usage (ADR-0087), as a person reads it: the record in `jr2 status <run>` (its
// JSON result on stdout, its `usage:` lines on stderr) and the `cost` of the run's summary in
// `jr2 runs`. The host-booted tier has no model: the stub Harness settles each swept Submission
// with the Usage that the scenario scripts (zeros when it scripts none), and can write that
// Settlement a set time after the sweep.

import { Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { E2EWorld } from "./world.ts";

type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
type Row = Tokens & { agent: string; model: string; submissions: number };
type Usage = Tokens & { complete: boolean; unknown?: number; by: Row[]; rest?: unknown };
type Status = { runId: string; status: string; usage?: Usage };
type Summary = { runId: string; cost?: number; costComplete?: boolean };

/** A cost is a sum of floats: compare it as a number, with a tolerance, never as text. */
const TOLERANCE = 1e-12;
const near = (actual: unknown, expected: number, what: string): void => {
  assert.equal(typeof actual, "number", `${what} is a number: ${JSON.stringify(actual)}`);
  assert.ok(Math.abs((actual as number) - expected) < TOLERANCE, `${what}: ${String(actual)}, expected ${expected}`);
};

/** What the stub settles from now on, by scenario: `settleWith` replaces the whole script, so a step
 * that sets one part keeps the other. */
type Script = { usage?: Tokens & { byModel?: Record<string, Tokens> }; settleDelayMs?: number };
const scripts = new WeakMap<E2EWorld, Script>();
async function script(world: E2EWorld, part: Script): Promise<void> {
  const next = { ...scripts.get(world), ...part };
  scripts.set(world, next);
  await world.scriptStub(next);
}

const tokens = (input: number, output: number, cost: number): Tokens => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
});

/** `jr2 status <run>`, as the operator or as a named Caller: the JSON result and the lines of
 * activity. */
async function statusOf(world: E2EWorld, as?: string): Promise<{ status: Status; lines: string[] }> {
  assert.ok(world.runId, "a runId was carried from a prior step");
  const r = await world.runCli(["status", world.runId], as === undefined ? {} : { as });
  assert.equal(r.code, 0, `jr2 status failed: ${r.stderr}`);
  return { status: world.resultJson<Status>(), lines: r.stderr.split("\n").filter((l) => l.startsWith("usage")) };
}

/** The run's summary in `jr2 runs --status all`. */
async function summaryOf(world: E2EWorld): Promise<Summary> {
  const r = await world.runCli(["runs", "--status", "all"]);
  assert.equal(r.code, 0, `jr2 runs failed: ${r.stderr}`);
  const row = world.resultJson<Summary[]>().find((s) => s.runId === world.runId);
  assert.ok(row, `jr2 runs lists the run: ${r.stdout}`);
  return row;
}

/** Poll `jr2 status` until the run's Usage is complete: a Settlement can be read after the run
 * ended (ADR-0087). */
async function completeUsage(world: E2EWorld): Promise<{ status: Status; lines: string[] }> {
  let last: { status: Status; lines: string[] } | undefined;
  for (const deadline = Date.now() + 40_000; Date.now() < deadline; ) {
    last = await statusOf(world);
    if (last.status.usage?.complete === true) return last;
    await sleep(100);
  }
  throw new Error(`the run's Usage did not become complete: ${JSON.stringify(last?.status.usage)}`);
}

/** The text of `jr2 status` for one part of a Usage whose cost is shown to 4 decimals. */
const parts = (t: Tokens, money: string): string =>
  `${t.input} in, ${t.output} out, ${t.cacheRead} cache read, ${t.cacheWrite} cache write, ${money}`;

Given(
  "the stub harness settles each swept Turn with {int} in, {int} out and a cost of {float}",
  async function (this: E2EWorld, input: number, output: number, cost: number): Promise<void> {
    await script(this, { usage: tokens(input, output, cost) });
  },
);

// One entry of `byModel` for each row of the table; the top fields are their sums.
Given(
  "the stub harness settles each swept Turn with the Usage of these models:",
  async function (this: E2EWorld, table: DataTable): Promise<void> {
    const byModel: Record<string, Tokens> = {};
    const sum = tokens(0, 0, 0);
    for (const r of table.hashes()) {
      const t = tokens(Number(r.in), Number(r.out), Number(r.cost));
      byModel[r.model!] = t;
      sum.input += t.input;
      sum.output += t.output;
      sum.cost += t.cost;
    }
    await script(this, { usage: { ...sum, byModel } });
  },
);

Given(
  "the stub harness writes each Settlement {int} ms after the sweep",
  async function (this: E2EWorld, ms: number): Promise<void> {
    await script(this, { settleDelayMs: ms });
  },
);

// A Menu pick of a named Agent of a Machine that the run starts with: its conversation is
// `<runId>/root/<agent>` (ADR-0057).
When(
  "the Agent {string} picks {string} with {string}",
  async function (this: E2EWorld, agent: string, tool: string, args: string): Promise<void> {
    assert.ok(this.runId, "a runId was carried from a prior step");
    const iid = `${this.runId}/root/${agent}`;
    const res = await fetch(`${this.server?.url}/agents/${encodeURIComponent(iid)}/events`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.authHeaders() },
      body: JSON.stringify({ type: tool, ...(JSON.parse(args) as object) }),
    });
    const body = (await res.json()) as { deliveryId?: string; error?: string };
    assert.equal(res.status, 200, `the delivery was accepted (got: ${body.error})`);
  },
);

/** The rows in record order; the sum is the sum of the rows. `jr2 status` prints the sum, and a line
 * for each row when there is more than one. */
function rowsAre({ status, lines }: { status: Status; lines: string[] }, table: DataTable): void {
  const usage = status.usage;
  assert.ok(usage?.complete === true, `the run's Usage is complete: ${JSON.stringify(usage)}`);
  const want = table.hashes();
  assert.equal(usage.by.length, want.length, `the rows: ${JSON.stringify(usage.by)}`);
  const sum = tokens(0, 0, 0);
  want.forEach((w, i) => {
    const row = usage.by[i]!;
    assert.equal(row.agent, w.agent, `row ${i}: ${JSON.stringify(row)}`);
    assert.equal(row.model, w.model, `row ${i}: ${JSON.stringify(row)}`);
    assert.equal(row.input, Number(w.in), `row ${i}: ${JSON.stringify(row)}`);
    assert.equal(row.output, Number(w.out), `row ${i}: ${JSON.stringify(row)}`);
    assert.equal(row.cacheRead, 0);
    assert.equal(row.cacheWrite, 0);
    near(row.cost, Number(w.cost), `row ${i}'s cost`);
    assert.equal(row.submissions, Number(w.submissions), `row ${i}: ${JSON.stringify(row)}`);
    sum.input += row.input;
    sum.output += row.output;
    sum.cost += Number(w.cost);
  });
  assert.equal(usage.input, sum.input, "the sum of the rows' input");
  assert.equal(usage.output, sum.output, "the sum of the rows' output");
  near(usage.cost, sum.cost, "the run's cost");
  assert.equal(usage.unknown, undefined, "no Submission is not known");
  assert.equal(usage.rest, undefined, "no Usage is past the bound of the rows");
  const total = lines[0] ?? "";
  assert.ok(total.startsWith(`usage: ${parts(sum, "$")}`), `jr2 status:\n${lines.join("\n")}`);
  assert.match(total, /, (\$\d+\.\d{4}|<\$0\.0001)$/, `jr2 status:\n${lines.join("\n")}`);
  assert.equal(lines.length, want.length > 1 ? want.length + 1 : 1, `jr2 status:\n${lines.join("\n")}`);
  if (want.length > 1) {
    want.forEach((w, i) => {
      const n = Number(w.submissions);
      assert.ok(
        lines[i + 1]?.startsWith(`usage: ${w.agent} on ${w.model}: ${w.in} in, ${w.out} out, `) &&
          lines[i + 1]?.endsWith(`, ${n} ${n === 1 ? "Submission" : "Submissions"}`),
        `the row line ${i}: ${lines[i + 1]}`,
      );
    });
  }
}

// A Settlement can be read after the run ended, so this step waits for the Usage to be complete.
Then("the run's Usage is complete, with the rows:", async function (this: E2EWorld, table: DataTable): Promise<void> {
  rowsAre(await completeUsage(this), table);
});

// One read, with no wait: what the record holds now.
Then(
  "the run's Usage is already complete, with the rows:",
  async function (this: E2EWorld, table: DataTable): Promise<void> {
    rowsAre(await statusOf(this), table);
  },
);

Then("`jr2 status` prints the usage line {string}", async function (this: E2EWorld, line: string): Promise<void> {
  const { lines } = await statusOf(this);
  assert.equal(lines[0], line, `jr2 status:\n${lines.join("\n")}`);
});

Then("`jr2 runs` gives the run a cost of {float}", async function (this: E2EWorld, cost: number): Promise<void> {
  const row = await summaryOf(this);
  near(row.cost, cost, "the summary's cost");
  assert.equal(row.costComplete, undefined, `a whole cost has no costComplete: ${JSON.stringify(row)}`);
});

Then(
  "the run's Usage is not complete, because a Settlement is not read yet",
  async function (this: E2EWorld): Promise<void> {
    const { status, lines } = await statusOf(this);
    const usage = status.usage;
    assert.ok(usage, `the record has a Usage while a read is open: ${JSON.stringify(status)}`);
    assert.equal(usage.complete, false, `the Usage is not complete: ${JSON.stringify(usage)}`);
    assert.equal(usage.unknown, undefined, `no Submission is not known: ${JSON.stringify(usage)}`);
    assert.deepEqual(usage.by, [], `nothing is counted yet: ${JSON.stringify(usage)}`);
    assert.deepEqual(
      lines,
      ["usage: 0 in, 0 out, 0 cache read, 0 cache write, at least $0.0000 (a Settlement is not read yet)"],
      `jr2 status:\n${lines.join("\n")}`,
    );
    const row = await summaryOf(this);
    assert.equal(row.costComplete, false, `jr2 runs says the cost is not whole: ${JSON.stringify(row)}`);
    assert.equal(row.cost, undefined, `nothing is counted, so no cost: ${JSON.stringify(row)}`);
  },
);

Then("the run has no Usage", async function (this: E2EWorld): Promise<void> {
  const { status, lines } = await statusOf(this);
  assert.equal(status.usage, undefined, `the record has no Usage: ${JSON.stringify(status.usage)}`);
  assert.deepEqual(lines, [], "jr2 status prints no usage line");
  const row = await summaryOf(this);
  assert.equal(row.cost, undefined, `no cost: ${JSON.stringify(row)}`);
  assert.equal(row.costComplete, undefined, `no costComplete: ${JSON.stringify(row)}`);
});

Then("the Caller {string} reads the run with no Usage", async function (this: E2EWorld, caller: string): Promise<void> {
  const { status, lines } = await statusOf(this, caller);
  assert.equal(status.runId, this.runId, `the Caller reads the run: ${JSON.stringify(status)}`);
  assert.equal(status.usage, undefined, `a Caller with no read scope gets no Usage: ${JSON.stringify(status)}`);
  assert.deepEqual(lines, [], "jr2 status prints no usage line");
});
