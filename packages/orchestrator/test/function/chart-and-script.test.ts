// A Script that a Machine lends to a Chart (ADR-0070, ADR-0090), on the rig of `_sandbox-rig.ts`: the door, the Open body and the
// compiled Chart are the real ones, and so are the runner, the program of the pod, the Harness and each program that the
// Script starts. The Chart is hostile text: it chooses the states, the routes and the input, and nothing else.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunHostOptions } from "../../src/runs/run-host.ts";
import { fakeWorkspace, handles } from "../_effects.ts";
import { waitFor } from "../_fixtures.ts";
import { telemetry } from "../_telemetry.ts";
import { CHARTED, chartedMachine } from "./_chart-machine.ts";
import { sandboxRig } from "./_sandbox-rig.ts";

/** A Chart that runs one Script and ends with its output. `top`: more of its first lines. */
const chartOf = (src: string, input: string, top = "", state = "") => `
initial = "running"
${top}
[states.running]
${state}
[states.running.invoke]
src = "${src}"
[states.running.invoke.input]
${input}
[[states.running.invoke.onDone]]
guard = "jr2.returned"
target = "good"
actions = [{ type = "set", path = "got", from = "{{event.output}}" }]
[[states.running.invoke.onDone]]
target = "bad"
actions = [{ type = "set", path = "got", from = "{{event.output}}" }]
[states.running.invoke.onError]
target = "bad"
actions = [{ type = "set", path = "got", from = "{{event.error}}" }]
[states.good]
type = "final"
entry = [{ type = "set", path = "end", from = "good" }]
[states.bad]
type = "final"
entry = [{ type = "set", path = "end", from = "bad" }]
[output]
end = "{{context.end}}"
got = "{{context.got}}"
`;
const NODE = 'node = "{{input.node}}"';

async function rigOf(
  t: TestContext,
  chart: string,
  input: object = {},
  repos: Record<string, string> = {},
  ports: Partial<RunHostOptions> = {},
) {
  const machine = chartedMachine(fakeWorkspace(handles(repos)), chart, input);
  const rig = await sandboxRig(t, machine, { workflow: CHARTED, ports });
  const boot = () => {
    const next = rig.boot();
    const resultOf = async (runId: string): Promise<any> => {
      await waitFor(() => next.host.status(runId)?.value === "done", 30_000);
      const { result, fault } = next.host.status(runId)!.context as { result?: unknown; fault?: string };
      assert.equal(fault, undefined);
      return result;
    };
    return { ...next, start: () => next.start(CHARTED), resultOf };
  };
  return { ...rig, boot };
}

test("a Chart runs a lent Script: the pod walks to the function of the file, and the Chart gives its input and routes on its outcome", async (t) => {
  const chart = chartOf("says", `${NODE}\ntext = { list = [1, "two"], topic = "{{input.topic}}" }`);
  const seen = telemetry();
  const rig = await rigOf(t, chart, { topic: "a {{context.got}} topic" }, {}, { tap: seen.tap });
  const { host, start, resultOf } = rig.boot();
  const runId = await start();
  // The text of a reference is no reference. A key that the Chart leaves out has the default of the schema.
  const value = { said: { list: [1, "two"], topic: "a {{context.got}} topic" }, most: 9, cwd: "/work" };
  assert.deepEqual(await resultOf(runId), {
    outcome: "done",
    output: { end: "good", got: { outcome: "returned", value } },
  });
  const [ran, ...others] = host.status(runId)!.functions!;
  assert.deepEqual(others, []);
  const { kind, slot, child, outcome, programs } = ran!;
  assert.deepEqual([kind, slot, child, outcome], ["script", "says", "0.outer.running/body", "returned"]);
  const line = `${process.execPath} -e 'process.stdin.pipe(process.stdout)'`;
  assert.deepEqual(programs, [{ n: 1, program: process.execPath, line, outcome: "exited", code: 0 }]);
  assert.equal(rig.pods.length, 1);
  // Its metrics have the name of the Workflow, which a Chart does not choose, and never a name of the Chart (ADR-0087).
  const label = `workflow=${CHARTED}`;
  assert.deepEqual(seen.series("jr2_effects_ended"), { [`${label},kind=script,outcome=returned`]: 1 });
  assert.deepEqual(seen.series("jr2_function_ready_seconds"), { [`${label},kind=script`]: 1 });
  assert.deepEqual(seen.series("jr2_script_programs_ended"), { [`${label},outcome=exited`]: 1 });
  const [effect] = seen.named("effect script");
  assert.deepEqual(
    [seen.named("program").map((s) => s.parentSpanId), seen.named("function wait").map((s) => s.parentSpanId)],
    [[effect!.spanId], [effect!.spanId]],
  );
});

test("a restart of the Orchestrator while a Chart's Script runs: the next one admits the Chart again and goes on with the same function", async (t) => {
  const rig = await rigOf(t, chartOf("waits", NODE));
  const first = rig.boot();
  const runId = await first.start();
  await waitFor(() => existsSync(join(rig.work, "pid")), 30_000);
  const [running] = first.host.status(runId)!.functions!;
  assert.deepEqual([running!.slot, running!.outcome], ["waits", "running"]);
  first.functions.stop();
  await first.host.stop(runId);
  const next = rig.boot();
  await next.host.restore();
  writeFileSync(join(rig.work, "go-on"), "");
  const { output } = await next.resultOf(runId);
  assert.deepEqual(output, { end: "good", got: { outcome: "returned", value: "end" } });
  assert.equal(readFileSync(join(rig.work, "starts"), "utf8"), "one\n");
  assert.equal(rig.pods.length, 1);
});

test("a Chart that leaves the state of a Script ends its program", async (t) => {
  // The Chart leaves the state after a fixed time, and the program must run by then. On a hosted runner with 4 cpus the
  // program wrote its pid more than 3 s after the start, so the Chart left a state in which nothing ran yet.
  const chart = chartOf("waits", NODE, "", 'after = { "15000" = "late" }')
    .replace("[states.good]", '[states.late]\ntype = "final"\n[states.good]')
    .replace(/^(end|got) = .*$/gm, "")
    .replace("[output]", '[output]\nend = "over"');
  const rig = await rigOf(t, chart);
  const { host, start, resultOf } = rig.boot();
  const runId = await start();
  await waitFor(() => existsSync(join(rig.work, "pid")) && readFileSync(join(rig.work, "pid"), "utf8") !== "", 30_000);
  const pid = Number(readFileSync(join(rig.work, "pid"), "utf8"));
  assert.deepEqual(await resultOf(runId), { outcome: "done", output: { end: "over" } });
  await waitFor(() => {
    try {
      return !process.kill(pid, 0);
    } catch {
      return true;
    }
  });
  assert.equal(host.status(runId)!.functions![0]!.outcome, "aborted");
});

test("a route that never ends stops at the ceiling of the transitions, and no function runs on", async (t) => {
  // The door refuses a Chart with no way to an end, so there is an end that no run of `ends` gets to.
  const again = `
initial = "one"
[states.one.invoke]
src = "ends"
onDone = "two"
onError = "over"
[states.two.invoke]
src = "ends"
onDone = "one"
[states.over]
type = "final"
`;
  const rig = await rigOf(t, again);
  const { host, start, resultOf } = rig.boot();
  const runId = await start();
  const { outcome, ceiling } = await resultOf(runId);
  assert.deepEqual([outcome, ceiling], ["ceiling", "transitions"]);
  // The first entry has one, and each of the 20 transitions has one.
  const functions = host.status(runId)!.functions!;
  assert.equal(functions.length, 21);
  assert.ok(functions.every(({ outcome }) => outcome === "returned"));
  assert.equal(rig.pods.length, 1, "one script pod serves the Workspace");
});

test("an input that a wide schema would take and that is too large or too deep is `invalid`, and nothing starts", async (t) => {
  const doubled = Array.from({ length: 11 }, () => '{ type = "set", path = "x", from = "{{context.x}}{{context.x}}" }');
  const large = chartOf("says", `${NODE}\ntext = "{{context.x}}"`, "", `entry = [${doubled.join(", ")}]`);
  const nested = `${"[".repeat(50)}"{{context.x}}"${"]".repeat(50)}`;
  const wrapped = Array.from({ length: 2 }, () => `{ type = "set", path = "x", from = ${nested} }`);
  const deep = chartOf("says", `${NODE}\ntext = "{{context.x}}"`, "", `entry = [${wrapped.join(", ")}]`);
  for (const [chart, why] of [
    [large, /the function cannot get: it is \d{7} bytes as JSON, and the bound is 1048576$/],
    [deep, /the function cannot get it: the value is more than 64 deep$/],
  ] as const) {
    const withContext = chart.replace("[states.running]", `[context]\nx = "${"x".repeat(1000)}"\n[states.running]`);
    const rig = await rigOf(t, withContext);
    const { start, resultOf } = rig.boot();
    const { output } = await resultOf(await start());
    assert.deepEqual([output.end, output.got.outcome], ["bad", "invalid"]);
    assert.match(output.got.message, why);
    assert.equal(rig.written().length, 0);
  }
});

test("a Worktree of another Workspace that a reference hides is `invalid`, and so is a `sha` that is no commit: nothing starts", async (t) => {
  const elsewhere = await rigOf(t, chartOf("says", `${NODE}\ntext = 1\nworktree = "{{input.where}}"`), {
    where: "/work/other/fix",
  });
  const one = elsewhere.boot();
  const { output } = await one.resultOf(await one.start());
  assert.deepEqual([output.end, output.got.outcome], ["bad", "invalid"]);
  assert.match(output.got.message, /names Repo Slot "other", which its Workspace does not carry/);
  assert.equal(elsewhere.written().length, 0);

  // The Chart has the two edges of the briefing, and no `onError`.
  const pinned = chartOf("pinned", 'worktree = "{{input.where}}"\nsha = "{{input.sha}}"').replace(
    /\[states\.running\.invoke\.onError\]\n.*\n.*\n/,
    "",
  );
  assert.doesNotMatch(pinned, /onError/);
  for (const [input, why] of [
    [{ sha: "main" }, /: its sha is "main", which is no full commit id: 40 or 64 characters, each 0 to 9 or a to f$/],
    [{ sha: "x".repeat(9000) }, /: its sha is "x{300}…", which is no full commit id/],
    [{ sha: { id: "a".repeat(40) } }, /: its sha is \{"id":"a{40}"\}, which is no full commit id/],
    [{ sha: "a".repeat(40), where: ["/work/app/default"] }, /: \["\/work\/app\/default"\] is not a Worktree path/],
    [{ sha: "a".repeat(40), where: "/work/app/fix\nmore" }, /: "\/work\/app\/fix\\nmore" is not a Worktree path/],
  ] as const) {
    const rig = await rigOf(t, pinned, { where: "/work/app/default", ...input }, { app: "/work/app" });
    const { host, start, resultOf } = rig.boot();
    const runId = await start();
    const { end, got } = (await resultOf(runId)).output;
    assert.deepEqual([end, got.outcome], ["bad", "invalid"]);
    assert.match(got.message, why);
    assert.equal(rig.written().length, 0);
    // The status of the run has it, as it has each other outcome.
    assert.deepEqual(
      host.status(runId)!.functions!.map((f) => [f.slot, f.outcome]),
      [["pinned", "invalid"]],
    );
  }
});

test("a Chart of a legal size whose context nests without end stops at the ceiling of the size, and the Orchestrator goes on", async (t) => {
  const nested = (n: number, what: string) => `${"[".repeat(n)}${what}${"]".repeat(n)}`;
  const deeper = Array.from(
    { length: 400 },
    () => `{ type = "set", path = "x", from = ${nested(50, '"{{context.x}}"')} }`,
  );
  const ends = (state: string, top = "", rest = "") => `
initial = "running"
${top}
[context]
x = "x"
[states.running]
${state}
after = { "50" = "end" }
[states.end]
type = "final"
${rest}`;
  const note = nested(20_000, '"x"');
  for (const [chart, input, what] of [
    [ends(`entry = [${deeper.join(", ")}]`), {}, "the Chart's context"],
    [ends(`entry = [{ type = "set", path = "x${".0".repeat(20_000)}", from = 1 }]`), {}, "the Chart's context"],
    [ends(`entry = [{ type = "increment", path = "x${".0".repeat(20_000)}" }]`), {}, "the Chart's context"],
    [ends("", "", '[output]\nx = "{{input.note}}"'), { note: JSON.parse(note) }, "the Chart's context"],
  ] as const) {
    assert.ok(chart.length < 65_536);
    const rig = await rigOf(t, chart, input);
    const { start, resultOf } = rig.boot();
    assert.deepEqual(await resultOf(await start()), {
      outcome: "ceiling",
      ceiling: "size",
      detail: `${what} nests more than 256 deep; an Open body holds at most that`,
    });
  }
});
