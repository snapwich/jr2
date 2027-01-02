// A Script with no `pin` over its whole path, with no cluster (ADR-0090): `script()` as an author writes it, on the rig of
// `_sandbox-rig.ts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EffectRow } from "../../src/effects/effect.ts";
import { SCRIPT_POD_FULL } from "../../src/effects/script-bounds.ts";
import type { RunHost } from "../../src/runs/run-host.ts";
import { waitFor } from "../_fixtures.ts";
import { attribute, telemetry } from "../_telemetry.ts";
import { ASSEMBLY } from "./_orchestrator.ts";
import { sandboxMachine as machineOf, sandboxRig as rigOf, type Ctx } from "./_sandbox-rig.ts";

const startsIn = (work: string): string[] =>
  existsSync(join(work, "starts")) ? readFileSync(join(work, "starts"), "utf8").trim().split("\n") : [];
const isGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
const waitingIn = (host: RunHost) => host.levels().filter((level) => level.metric === "jr2_functions_waiting");
/** The processes that this one started and that run. */
const childrenOf = (pid: number): number[] =>
  readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number);

test("a Script starts two real programs, reads a file that one of them wrote, and gives its value; the status has its programs", async (t) => {
  const seen = telemetry();
  const rig = await rigOf(t, machineOf("builds"), { ports: { tap: seen.tap } });
  const { host, start, feed, functions } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => host.status(runId)?.value === "done", 30_000);
  const { result, fault } = host.status(runId)!.context as Ctx;
  assert.equal(fault, undefined);
  const value = { size: 7, code: 0, said: "é", there: [true, false] };
  assert.deepEqual(result, { outcome: "returned", value });
  assert.equal(readFileSync(join(rig.work, "notes/a.txt"), "utf8"), "written");

  const [ran, ...others] = host.status(runId)!.functions!;
  assert.deepEqual(others, []);
  const { effect, at, ...shown } = ran!;
  assert.ok(effect !== "" && at !== "");
  assert.deepEqual(shown, {
    kind: "script",
    slot: "builds",
    child: "0.outer.running",
    outcome: "returned",
    runs: 1,
    programs: [
      `'require("node:fs").writeFileSync("out.json", JSON.stringify({ size: 7 }))'`,
      "'process.stdin.pipe(process.stdout)'",
    ].map((code, i) => ({
      n: i + 1,
      program: process.execPath,
      line: `${process.execPath} -e ${code}`,
      outcome: "exited",
      code: 0,
    })),
  });
  const wrote = feed.flatMap((e) => (e.kind === "effect" && e.program === 2 ? [e.text ?? ""] : []));
  assert.match(wrote[0]!, /^\$ .* -e process\.stdin\.pipe/);
  assert.ok(wrote.slice(1).join("").includes("é"));

  // The metrics and the spans (ADR-0087).
  assert.deepEqual(seen.series("jr2_function_ready_seconds"), { "workflow=scripts,kind=script": 1 });
  assert.deepEqual(seen.series("jr2_script_pods_taken"), { "result=new": 1 });
  assert.deepEqual(seen.series("jr2_script_programs_ended"), { "workflow=scripts,outcome=exited": 2 });
  assert.deepEqual(functions.runner.pods.counts(), [{ kind: "script", state: "serving", count: 1 }]);
  const [effectSpan] = seen.named("effect script");
  assert.equal(attribute(effectSpan!, "jr2.script.programs"), 2);
  const [waited] = seen.named("function wait");
  assert.equal(waited!.parentSpanId, effectSpan!.spanId);
  const programs = seen.named("program");
  assert.deepEqual(
    programs.map((s) => [s.parentSpanId, attribute(s, "jr2.program.outcome"), attribute(s, "jr2.program.code")]),
    [1, 2].map(() => [effectSpan!.spanId, "exited", 0]),
  );
  assert.ok(programs.every((s) => s.start >= waited!.end && s.end <= effectSpan!.end));
  assert.ok(!JSON.stringify(seen.spans).includes("process.stdin"), "a span has no argv");
  // The end of the Script forgets each call at the Harness.
  await waitFor(() => rig.harness.requests.includes(`DELETE /exec/${effect}/calls`));
});

test("a Script with no `input` schema gets `{}` in its real pod, whatever the state gives (ADR-0090)", async (t) => {
  const rig = await rigOf(t, machineOf("absent", { input: undefined }));
  const { host, start } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => host.status(runId)?.value === "done", 30_000);
  assert.deepEqual((host.status(runId)!.context as Ctx).result, { outcome: "returned", value: { input: {} } });
});

test("a program that fails is an error that the function catches, and one that is not found has 127", async (t) => {
  const seen = telemetry();
  const rig = await rigOf(t, machineOf("recovers"), { ports: { tap: seen.tap } });
  const { host, start } = rig.boot();
  const runId = await start("scripts");
  await waitFor(() => host.status(runId)?.value === "done", 30_000);
  const value = { code: 3, stderr: "broken\n", lost: 127 };
  assert.deepEqual((host.status(runId)!.context as Ctx).result, { outcome: "returned", value });
  assert.deepEqual(
    host.status(runId)!.functions![0]!.programs!.map(({ outcome, code }) => [outcome, code]),
    [
      ["exited", 3],
      ["not-started", undefined],
    ],
  );
  const ends = { "workflow=scripts,outcome=exited": 1, "workflow=scripts,outcome=not-started": 1 };
  assert.deepEqual(seen.series("jr2_script_programs_ended"), ends);
  assert.deepEqual(
    seen.named("program").map((s) => attribute(s, "jr2.program.code")),
    [3, undefined],
  );
});

for (const refused of [false, true]) {
  const got = refused ? "and that the operator refuses: it counts as `new` alone" : "counts as `ready`";
  test(`a Script that takes a pod of the pool ${got} (ADR-0087)`, async (t) => {
    const seen = telemetry();
    let first: string | undefined;
    const refuse = (name: string) => (refused && (first ??= name) === name ? "the node n1 lost a Proof" : undefined);
    const rig = await rigOf(t, machineOf("builds"), { ports: { tap: seen.tap }, refuse });
    const { host, start, functions } = rig.boot();
    const { pods } = functions.runner;
    const isReady = () => pods.counts().some((c) => c.state === "ready" && c.count === 1);
    pods.keepReady([{ assembly: ASSEMBLY, size: 1 }]);
    await waitFor(isReady, 30_000);
    const runId = await start("scripts");
    await waitFor(() => host.status(runId)?.value === "done", 30_000);
    assert.equal(((host.status(runId)!.context as Ctx).result as { outcome: string }).outcome, "returned");
    assert.equal(first !== undefined, refused, "the take of the ready pod was refused");
    assert.deepEqual(seen.series("jr2_script_pods_taken"), { [`result=${refused ? "new" : "ready"}`]: 1 });
    // The pool makes the next pod: its process must be there before the test ends.
    await waitFor(isReady, 30_000);
  });
}

test("a restart of the Orchestrator while a program runs: the next one follows it, and no program starts a second time", async (t) => {
  const seen = telemetry();
  const rig = await rigOf(t, machineOf("marks"), { ports: { tap: seen.tap } });
  const first = rig.boot();
  const runId = await first.start("scripts");
  await waitFor(() => startsIn(rig.work).length === 2, 30_000);
  first.functions.stop();
  await first.host.stop(runId);
  const stoppedAt = Date.now();
  assert.ok(!rig.harness.requests.some((r) => r.startsWith("DELETE")), "nothing ends a program");
  assert.deepEqual(seen.series("jr2_script_programs_ended"), { "workflow=scripts,outcome=exited": 1 }, "one ended");

  const next = rig.boot();
  await next.host.restore();
  assert.deepEqual(
    next.host.status(runId)!.functions!.map(({ outcome, programs }) => [outcome, programs!.length]),
    [["running", 2]],
  );
  writeFileSync(join(rig.work, "go-on"), "");
  await waitFor(() => next.host.status(runId)?.value === "done", 30_000);
  const value = ["end of one", "end of two", "end of three"];
  assert.deepEqual((next.host.status(runId)!.context as Ctx).result, { outcome: "returned", value });
  assert.deepEqual(startsIn(rig.work), ["one", "two", "three"]);
  assert.equal(rig.pods.length, 1);
  assert.equal(next.host.status(runId)!.functions![0]!.programs!.length, 3);
  // Each fact counts one time over the two processes, and a program has the start that the first one wrote.
  assert.deepEqual(seen.series("jr2_function_ready_seconds"), { "workflow=scripts,kind=script": 1 });
  assert.deepEqual(seen.series("jr2_script_pods_taken"), { "result=new": 1 });
  assert.deepEqual(seen.series("jr2_script_programs_ended"), { "workflow=scripts,outcome=exited": 3 });
  assert.equal(attribute(seen.named("effect script")[0]!, "jr2.script.programs"), 3);
  assert.equal(seen.named("program").filter((s) => s.start < stoppedAt).length, 2);
});

test("a program for whose output the Harness has no room waits, and the status of its run says so until it starts", async (t) => {
  const seen = telemetry();
  const rig = await rigOf(t, machineOf("large"), { ports: { tap: seen.tap } });
  const { host, start } = rig.boot();
  const runs = [await start("scripts"), await start("scripts")];
  await waitFor(() => startsIn(rig.work).length === 2, 30_000);
  const last = await start("scripts");
  await waitFor(() => host.status(last)!.waiting.some((w) => /Harness/.test(w.message)), 30_000);
  const [wait] = host.status(last)!.waiting;
  assert.ok(wait!.on === "function");
  assert.deepEqual([wait!.slot, wait!.child], ["large", "0.outer.running"]);
  assert.match(wait!.message, /^the Harness has no room: .* the outputs that the Harness holds leave no room/);
  assert.equal(startsIn(rig.work).length, 2);
  // The function runs and has its pod, and it is one that waits all the same (ADR-0087).
  assert.deepEqual(waitingIn(host), [{ metric: "jr2_functions_waiting", labels: { kind: "script" }, value: 1 }]);
  assert.deepEqual(seen.series("jr2_function_ready_seconds"), { "workflow=scripts,kind=script": 3 });
  writeFileSync(join(rig.work, "go-on"), "");
  for (const run of [...runs, last]) {
    await waitFor(() => host.status(run)?.value === "done", 30_000);
    assert.deepEqual((host.status(run)!.context as Ctx).result, { outcome: "returned", value: "end\n" });
    assert.deepEqual(host.status(run)!.waiting, []);
  }
  assert.deepEqual(waitingIn(host), []);
});

test("a fifth Script of a Workspace waits for its place in the script pod: the status, the gauge and its span have that wait, and it takes no pod more", async (t) => {
  const seen = telemetry();
  const rig = await rigOf(t, machineOf("marks"), { ports: { tap: seen.tap } });
  const { host, start } = rig.boot();
  const runs: string[] = [];
  for (let n = 0; n < 4; n++) runs.push(await start("scripts"));
  await waitFor(() => startsIn(rig.work).filter((name) => name === "two").length === 4, 30_000);
  const last = await start("scripts");
  await waitFor(() => host.status(last)!.waiting.length === 1, 30_000);
  const [wait] = host.status(last)!.waiting;
  assert.deepEqual([wait!.on, wait!.message], ["function", SCRIPT_POD_FULL]);
  assert.deepEqual(waitingIn(host), [{ metric: "jr2_functions_waiting", labels: { kind: "script" }, value: 1 }]);
  assert.deepEqual(seen.series("jr2_function_ready_seconds"), { "workflow=scripts,kind=script": 4 });
  const freedAt = Date.now();
  writeFileSync(join(rig.work, "go-on"), "");
  for (const run of [...runs, last]) await waitFor(() => host.status(run)?.value === "done", 30_000);
  assert.deepEqual(waitingIn(host), []);
  assert.deepEqual(seen.series("jr2_function_ready_seconds"), { "workflow=scripts,kind=script": 5 });
  assert.deepEqual(seen.series("jr2_script_pods_taken"), { "result=new": 1 });
  assert.equal(rig.pods.length, 1);
  const [span, ...others] = seen.named("function wait").filter((s) => s.end >= freedAt);
  assert.deepEqual([others.length, span!.start <= freedAt], [0, true]);
});

test("the exit of the state ends the program of the Script in the Sandbox", async (t) => {
  const seen = telemetry();
  const rig = await rigOf(t, machineOf("lives"), { ports: { tap: seen.tap } });
  const { host, start } = rig.boot();
  const runId = await start("scripts");
  const pidFile = join(rig.work, "pid");
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 30_000);
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isGone(pid), false);
  host.sendToGate(runId, "0.outer.running.leave", { type: "leave" });
  await waitFor(() => isGone(pid));
  await waitFor(() => host.status(runId)!.value === "done");
  // The program has no outcome: jr2 ended it with the Script.
  const { outcome, programs } = host.status(runId)!.functions![0]!;
  assert.equal(outcome, "aborted");
  assert.deepEqual(
    programs!.map(({ line, ...rest }) => [rest, line!.startsWith(`${process.execPath} -e '`)]),
    [[{ n: 1, program: process.execPath }, true]],
  );
  assert.deepEqual(seen.series("jr2_script_programs_ended"), { "workflow=scripts,outcome=aborted": 1 });
  const [effect] = seen.named("effect script");
  assert.deepEqual(
    [attribute(effect!, "jr2.effect.outcome"), attribute(effect!, "jr2.script.programs")],
    ["aborted", 1],
  );
  assert.equal(seen.named("program")[0]!.parentSpanId, effect!.spanId);
});

test("an Orchestrator that ends between the exit of the state and the end of the programs: the next one ends them, one time", async (t) => {
  const rig = await rigOf(t, machineOf("lives"));
  const first = rig.boot();
  const runId = await first.start("scripts");
  const pidFile = join(rig.work, "pid");
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 30_000);
  const pid = Number(readFileSync(pidFile, "utf8"));
  // A failure of this test leaves no program.
  t.after(() => void (isGone(pid) || process.kill(pid, "SIGKILL")));
  const rows = async () =>
    Object.values(((await rig.store.load(runId))!.snapshot as { effects: Record<string, EffectRow> }).effects);
  rig.cutOff();
  first.host.sendToGate(runId, "0.outer.running.leave", { type: "leave" });
  await waitFor(() => first.host.status(runId)!.value === "done");
  first.functions.stop();
  await first.host.stop(runId);
  const [row] = await rows();
  assert.ok(row!.state === "aborted" && row!.left?.in === "sandbox", JSON.stringify(row));
  assert.equal(isGone(pid), false);
  // The function waits in the script pod of the Workspace, which stays: its process is the leader of a group of its own.
  const [functionPid] = childrenOf(rig.pods[0]!.process.pid!);
  assert.ok(functionPid !== undefined && !isGone(functionPid));
  const deletes = () => rig.harness.requests.filter((r) => r.startsWith("DELETE"));
  assert.deepEqual(deletes(), []);

  const second = rig.boot();
  await second.host.restore();
  await waitFor(() => isGone(pid));
  await waitFor(() => isGone(functionPid));
  assert.equal(rig.pods[0]!.process.exitCode, null);
  assert.deepEqual(deletes(), [`DELETE /exec/${row!.left.exec}/calls`]);
  for (const until = Date.now() + 5000; "left" in (await rows())[0]!; ) {
    assert.ok(Date.now() < until, "the row says that the end is done");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  second.functions.stop();
  await second.host.stop(runId);
  const third = rig.boot();
  await third.host.restore();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(deletes().length, 1);
});

test("a Harness that started again knows no program: a Script ends `unknown`, and an idempotent one runs again whole", async (t) => {
  for (const idempotent of [false, true]) {
    const rig = await rigOf(t, machineOf("marks", { idempotent }));
    const { host, start } = rig.boot();
    const runId = await start("scripts");
    await waitFor(() => startsIn(rig.work).length === 2, 30_000);
    rig.harness.restart();
    if (idempotent) writeFileSync(join(rig.work, "go-on"), "");
    await waitFor(() => host.status(runId)?.value === "done", 30_000);
    const result = (host.status(runId)!.context as Ctx).result as { outcome: string; reason?: string };
    if (!idempotent) {
      assert.equal(result.outcome, "unknown");
      assert.match(result.reason!, /the Harness lost it while it ran/);
      assert.deepEqual(startsIn(rig.work), ["one", "two"]);
      assert.equal(host.status(runId)!.functions![0]!.programs![1]!.outcome, "unknown");
      continue;
    }
    assert.equal(result.outcome, "returned");
    assert.deepEqual(startsIn(rig.work), ["one", "two", "one", "two", "three"]);
    const { effect, runs, programs } = host.status(runId)!.functions![0]!;
    assert.deepEqual([runs, programs!.length], [2, 3]);
    // The end of the lost run is at the Harness before the first program of the next one.
    const { requests } = rig.harness;
    const ended = requests.indexOf(`DELETE /exec/${effect}/calls`);
    const again = requests.indexOf(`POST /exec/${effect}.2/calls/1`);
    assert.ok(ended !== -1 && ended < again, requests.join("\n"));
  }
});
