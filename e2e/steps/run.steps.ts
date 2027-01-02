// Action + assertion steps for the run-control verbs (`run`, `runs`, `status`) and the generic output
// contract (stdout = the one machine-readable result, stderr = human activity, plus the exit code).

import { Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { E2EWorld } from "./world.ts";

type RunStatus = { runId: string; status: string; context: { reply?: string } };

// --- actions -------------------------------------------------------------------------------------

When("I run {string} with message {string}", async function (this: E2EWorld, wf: string, message: string) {
  await this.runCli(["run", wf, "--input", JSON.stringify({ message })]);
  this.runId = this.resultJson<RunStatus>().runId; // blocking run prints the terminal RunStatus
});

When("I run {string} detached", async function (this: E2EWorld, wf: string): Promise<void> {
  await this.runCli(["run", wf, "--detach"]);
});

When("I start the {string} workflow detached", async function (this: E2EWorld, wf: string): Promise<void> {
  await this.runCli(["run", wf, "--detach"]);
  this.runId = this.resultJson<{ runId: string }>().runId;
});

When(
  "I start the {string} workflow detached with the input {string}",
  async function (this: E2EWorld, wf: string, input: string): Promise<void> {
    await this.runCli(["run", wf, "--input", input, "--detach"]);
    this.runId = this.resultJson<{ runId: string }>().runId;
  },
);

When("I list the runs", async function (this: E2EWorld): Promise<void> {
  await this.runCli(["runs"]);
});

/** `jr2 runs` with its filters (ADR-0009), split on spaces: `--status ended --workflow ping`. */
When("I list the runs with {string}", async function (this: E2EWorld, flags: string): Promise<void> {
  const r = await this.runCli(["runs", ...flags.split(" ")]);
  assert.equal(r.code, 0, `jr2 runs ${flags} failed: ${r.stderr}`);
});

When("I check the status of that run", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a runId was carried from a prior step");
  await this.runCli(["status", this.runId]);
});

When("I check the status of that run by its first {int} characters", async function (this: E2EWorld, n: number) {
  assert.ok(this.runId, "a runId was carried from a prior step");
  await this.runCli(["status", this.runId.slice(0, n)]);
});

When("I check the status of run id {string}", async function (this: E2EWorld, runId: string): Promise<void> {
  await this.runCli(["status", runId]);
});

When("I run an unknown command", async function (this: E2EWorld): Promise<void> {
  await this.runCli(["frobnicate"]);
});

/** A start with a caller-chosen payload — what the workflow's declared input schema judges
 * (ADR-0033). Detached: the refusal is the door's, and there is no feed to attach to. */
When("I start {string} with input {string}", async function (this: E2EWorld, wf: string, input: string) {
  await this.runCli(["run", wf, "--detach", "--input", input]);
});

/** `jr2 watch <runId> --json`: the feed replays the run's current status on attach, and the verb
 * follows it to the end — on a settled run, it prints its terminal status, once. */
When("I watch that run", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a runId was carried from a prior step");
  await this.runCli(["watch", this.runId, "--json"]);
});

/**
 * `jr2 watch` on a LIVE run, ended from outside: the follow is started and left running, the run
 * is cancelled by a second invocation, and the follow must then print the settled status and
 * exit on its own. The two invocations overlap on purpose — that is what "follows until it
 * settles" means — and `last` is the follow's, assigned after both are done.
 */
When("I watch that run while it is cancelled", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a runId was carried from a prior step");
  const following = this.runCli(["watch", this.runId, "--json"]);
  // Let the follow attach before the run ends, so what it sees is a delta and not only a replay;
  // either way the assertion holds, since a settled run streams its final status once.
  await sleep(500);
  const cancel = await this.runCli(["send", this.runId, "--event", "CANCEL"]);
  assert.equal(cancel.code, 0, `jr2 send CANCEL failed: ${cancel.stderr}`);
  this.last = await following;
});

/** The `jr2 watch` that a scenario started and did not wait for. */
type Watch = ReturnType<E2EWorld["startCli"]> & { ended: Promise<number> };
const watches = new WeakMap<E2EWorld, Watch>();

/** `jr2 watch --output` of a live run, left running: the steps after it change the run. */
When("I start to watch that run with its output", { timeout: 60_000 }, async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a runId was carried from a prior step");
  const watch = this.startCli(["watch", this.runId, "--output"]);
  const ended = new Promise<number>((resolve) => watch.child.on("close", (code) => resolve(code ?? 1)));
  this.closers.push(async () => void watch.child.kill());
  watches.set(this, { ...watch, ended });
  await watchPrints(this, "  → active");
});

/** Wait for a line that starts with this text in what the watch printed, and give all that it printed. */
export async function watchPrints(world: E2EWorld, line: string, ms = 30_000): Promise<string> {
  const watch = watches.get(world);
  assert.ok(watch, "a step before started `jr2 watch`");
  for (const deadline = Date.now() + ms; ; await sleep(50)) {
    const { stdout, stderr } = watch.output();
    // The last piece can be a part of a line.
    if (
      stdout
        .split("\n")
        .slice(0, -1)
        .some((l) => l.startsWith(line))
    )
      return stdout;
    if (Date.now() > deadline) assert.fail(`jr2 watch did not print "${line}":\n${stdout}\n${stderr}`);
  }
}

Then(
  "the watch prints the line {string}, and not yet {string}",
  { timeout: 360_000 },
  async function (this: E2EWorld, line: string, later: string): Promise<void> {
    const text = await watchPrints(this, `  ${line}`, 300_000);
    assert.ok(!text.split("\n").includes(`  ${later}`), text);
  },
);

Then(
  "the watch ends after the line {string}",
  { timeout: 180_000 },
  async function (this: E2EWorld, line: string): Promise<void> {
    await watchPrints(this, `  ${line}`, 150_000);
    assert.equal(await watches.get(this)!.ended, 0);
  },
);

/** Each line that the Effect of this slot gave, in the order of the feed. */
export const watchPrinted = (world: E2EWorld, slot: string): string[] =>
  watches
    .get(world)!
    .output()
    .stdout.split("\n")
    .filter((l) => /^ {2}([^ []+)(\[\d+\])?(?: in .+?)?(?: │|:)/.exec(l)?.[1] === slot);

Then(
  "the watch printed this output of the slot {string} and no other:",
  function (this: E2EWorld, slot: string, table: DataTable): void {
    assert.deepEqual(
      watchPrinted(this, slot),
      table.raw().map(([line]) => `  ${line}`),
      watches.get(this)!.output().stdout,
    );
  },
);

/** `jr2 status` with NO run names the instance (ADR-0048/0051): its data-plane switch and each Repo
 * of the Repo cache with its last fetch or git's error — the report a human asks for when a Repo
 * will not clone.
 * A REPORT verb (ADR-0009 as amended): `--json` for the object the assertion reads. */
When("I ask for the instance's status", async function (this: E2EWorld): Promise<void> {
  await this.runCli(["status", "--json"]);
});

// --- assertions ----------------------------------------------------------------------------------

Then("the run reaches {string} on stderr", function (this: E2EWorld, state: string): void {
  assert.match(this.last?.stderr ?? "", new RegExp(`→ ${state}\\b`), "status delta streamed to stderr");
});

Then("stdout is the terminal status with reply {string}", function (this: E2EWorld, reply: string): void {
  const s = this.resultJson<RunStatus>();
  assert.equal(s.status, "done");
  assert.equal(s.context.reply, reply);
});

/** A blocking run with no input: what `jr2 run <workflow>` prints when the run ends. */
When("I run {string} to its end", async function (this: E2EWorld, wf: string): Promise<void> {
  await this.runCli(["run", wf]);
  this.runId = this.resultJson<RunStatus>().runId;
});

/** The terminal status on stdout (ADR-0073): its Run status, and the output of the run. For a run
 * that ended `failed`, the output is the Failure, `{ reason, detail? }`, and `fault` stays empty. */
Then(
  "stdout is the terminal status {string} with output {string}",
  function (this: E2EWorld, status: string, output: string): void {
    const s = this.resultJson<RunStatus & { output?: unknown; fault?: string }>();
    assert.equal(s.status, status, JSON.stringify(s));
    assert.deepEqual(s.output, JSON.parse(output));
    assert.equal(s.fault, undefined, "a Failure is no fault");
  },
);

Then("stderr says {string}", function (this: E2EWorld, line: string): void {
  assert.ok(
    (this.last?.stderr ?? "").split("\n").some((l) => l.trim() === line),
    `stderr has the line ${JSON.stringify(line)}:\n${this.last?.stderr}`,
  );
});

Then("stdout is a bare runId", function (this: E2EWorld): void {
  const printed = this.resultJson<{ runId?: string }>();
  assert.ok(printed.runId, "detach prints the runId");
  assert.deepEqual(Object.keys(printed), ["runId"], "and nothing else");
});

Then("the run appears in the runs list", function (this: E2EWorld): void {
  const list = this.resultJson<Array<{ runId: string }>>();
  assert.ok(
    list.some((r) => r.runId === this.runId),
    "the live run is listed",
  );
});

Then("the run appears in the runs list with status {string}", function (this: E2EWorld, status: string): void {
  const list = this.resultJson<Array<{ runId: string; status: string }>>();
  const found = list.find((r) => r.runId === this.runId);
  assert.ok(found, `the run is listed: ${JSON.stringify(list)}`);
  assert.equal(found.status, status);
});

Then("the run does not appear in the runs list", function (this: E2EWorld): void {
  const list = this.resultJson<Array<{ runId: string }>>();
  assert.ok(!list.some((r) => r.runId === this.runId), `the run is not listed: ${JSON.stringify(list)}`);
});

/** The cluster's half of the Instance's status is read with kube credentials (ADR-0009). A status that
 * addresses the Orchestrator by its URL, as each scenario of this tier does, reads the Orchestrator
 * alone, and says so: it does not print an empty cluster. */
Then("it reports that the cluster was not read", async function (this: E2EWorld): Promise<void> {
  assert.equal(this.last?.code, 0, `jr2 status failed: ${this.last?.stderr}`);
  const report = this.resultJson<{ assembly?: unknown; cluster?: { notRead?: string } }>();
  assert.ok(report.assembly !== undefined, "the Orchestrator's half is there");
  assert.match(report.cluster?.notRead ?? "", /kube credentials/, "the report says why the cluster is not there");
  // And the lines, the form without `--json`: the answer is in words.
  const table = await this.runCli(["status"]);
  assert.equal(table.code, 0, `jr2 status failed: ${table.stderr}`);
  assert.match(table.stdout, /^cluster: not read — /m, "the lines say so in words");

  assert.doesNotMatch(table.stdout, /^\{/, "a report verb prints no JSON without --json");
});

Then("the status is {string}", function (this: E2EWorld, status: string): void {
  assert.equal(this.resultJson<RunStatus>().status, status);
});

/** A drifted run is kept and readable by id (ADR-0030), but it is not LIVE: `jr2 runs` lists the
 * runs the host resumed, and a refused one was never registered. */
Then("the run is absent from the runs list", async function (this: E2EWorld): Promise<void> {
  assert.ok(this.runId, "a runId was carried from a prior step");
  const r = await this.runCli(["runs"]);
  assert.equal(r.code, 0, `jr2 runs failed: ${r.stderr}`);
  const list = this.resultJson<Array<{ runId: string }>>();
  assert.ok(!list.some((run) => run.runId === this.runId), "a run the boot refused is not a live run");
});

/** The last status line the follow printed — a `-f` prints one per delta and ends on the
 * settled one, so the terminal line is the run's end. */
Then("the last status printed is {string}", function (this: E2EWorld, status: string): void {
  assert.equal(this.resultJson<RunStatus>().status, status);
});

/** The door's refusal (ADR-0033), as the CLI relays it: the workflow by name, and the field the
 * declared schema rejected — the same words `POST /workflows/:name/runs` answers 400 with. */
Then(
  "stderr refuses the input for workflow {string} naming {string}",
  function (this: E2EWorld, wf: string, field: string): void {
    assert.match(this.last?.stderr ?? "", new RegExp(`error: invalid input for workflow "${wf}"`));
    assert.match(this.last?.stderr ?? "", new RegExp(field), "the refusal names what the schema expected");
  },
);

Then("the reply is {string}", function (this: E2EWorld, reply: string): void {
  assert.equal(this.resultJson<RunStatus>().context.reply, reply);
});

Then("the command exits {int}", function (this: E2EWorld, code: number): void {
  assert.equal(this.last?.code, code);
});

Then("stderr reports an error", function (this: E2EWorld): void {
  assert.match(this.last?.stderr ?? "", /error:/);
});

// A usage complaint, not a runtime `error:` — the argument itself is malformed, so nothing was asked
// of the orchestrator. That split is what the 2-vs-1 exit code carries.
Then("stderr says the run id is too short", function (this: E2EWorld): void {
  assert.match(this.last?.stderr ?? "", /too short/);
});

Then("stderr reports an unknown command", function (this: E2EWorld): void {
  assert.match(this.last?.stderr ?? "", /unknown command/);
});
