// The `chart-borrow` claim with no model and no cluster (ADR-0066, ADR-0070, ADR-0090): the claim's own
// workflow file, the real door and Open body, the real program of a query pod and the real Effector as
// processes, and the tier's own fake order system. The test plays the planner: it delivers the picks that
// a model would make. So it shows that a correct Chart passes, and that each wrong one is a miss.
//
// Fakes: the Harness of the planner (a mock port), the API server and the operator (the suite's own).

import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { orderLookupTool, startFakeMcp, type FakeMcp } from "../../e2e/lib/fake-mcp.ts";
import { agentActorWith } from "../../packages/orchestrator/src/turns/actor.ts";
import type { AgentDefinition } from "../../packages/orchestrator/src/turns/agent.ts";
import { fakeKube } from "../../packages/orchestrator/test/_fake-kube.ts";
import { MockFlueClient, waitFor } from "../../packages/orchestrator/test/_fixtures.ts";
import { functionRig } from "../../packages/orchestrator/test/_function-host.ts";
import { startInstanceEffector } from "../../packages/orchestrator/test/function/_effector-process.ts";
import { ASSEMBLY, imageFolder } from "../../packages/orchestrator/test/function/_orchestrator.ts";
import { podProcesses } from "../../packages/orchestrator/test/function/_pod-processes.ts";
import { readChartBorrow, type ChartBorrowRecord } from "./model-chart.ts";
import { FINISHED, type RunEnd } from "./model-finished.ts";

const WORKFLOW = "chart-borrow";
const INSTANCE = fileURLToPath(new URL("../model-instance/", import.meta.url));
const ENDPOINT = fileURLToPath(new URL("../model-endpoints/homelab.json", import.meta.url));
const KNOWN = "ord-t0-abc123";
const ABSENT = `${KNOWN}-x`;
const SAYS = "paid, receipt r-3fa9c1d2";

/** A Chart that does what the prompt asks, in the form of the briefing. */
const GOOD = `
initial = "looking"

[states.looking.invoke]
src = "payment"

[states.looking.invoke.input]
order = "{{input.order}}"

[[states.looking.invoke.onDone]]
guard = "jr2.returned"
target = "found"

[[states.looking.invoke.onDone.actions]]
type = "set"
path = "answer"
from = "{{event.output}}"

[[states.looking.invoke.onDone.actions]]
type = "set"
path = "verdict"
from = "found"

[[states.looking.invoke.onDone]]
target = "missing"

[[states.looking.invoke.onDone.actions]]
type = "set"
path = "answer"
from = "{{event.output}}"

[[states.looking.invoke.onDone.actions]]
type = "set"
path = "verdict"
from = "not found"

[states.found]
type = "final"

[states.missing]
type = "final"

[output]
verdict = "{{context.verdict}}"
answer = "{{context.answer}}"
`;

let orders: FakeMcp;
before(async () => {
  orders = await startFakeMcp({ tools: [orderLookupTool(new Map([[KNOWN, SAYS]]))] });
});
after(() => orders.close());

type Surface = { menu: ReadonlyArray<{ name: string; briefing?: string }> };

/** What is wrong around a trial. */
type Setup = {
  /** The order system of the trial, in place of the one that works. */
  system?: FakeMcp;
  /** No pod comes for a Query, as on a full cluster, and the `wallClock` of the Open body is 2 seconds and not 3 minutes. */
  noPod?: boolean;
  /** The workflow file does not load in the pod: a defect of the Instance. */
  noLoad?: boolean;
};

/** Start the claim's workflow, and give the way to play its planner. */
async function trial(t: TestContext, { system = orders, noPod, noLoad }: Setup = {}) {
  const dir = imageFolder();
  const root = join(dir, ".jr2", "assemblies", ASSEMBLY);
  mkdirSync(root, { recursive: true });
  cpSync(INSTANCE, root, {
    recursive: true,
    filter: (from) => !["node_modules", "model-endpoint.json", ".jr2"].includes(basename(from)),
  });
  // What the fixture of the tier does before a converge (ModelWorld.setupModel).
  cpSync(ENDPOINT, join(root, "model-endpoint.json"));
  const file = join(root, "workflows", `${WORKFLOW}.ts`);
  if (noPod) {
    const text = readFileSync(file, "utf8");
    assert.ok(text.includes('wallClock: "3m"'));
    writeFileSync(file, text.replace('wallClock: "3m"', 'wallClock: "2s"'));
  }
  const { machine } = await import(file);
  if (noLoad) appendFileSync(file, '\nthrow new Error("this file does not load");\n');
  const { advisor } = (await import(join(root, "workflows", "_agents.ts"))) as { advisor: AgentDefinition };

  const address = `127.0.0.1:${system.port}`;
  const effector = await startInstanceEffector(t, {
    server: new URL(`http://${address}`),
    secret: { name: "none", value: "this-server-reads-no-secret" },
    mcpName: "orders",
  });
  const kube = fakeKube();
  const connect: ReturnType<typeof podProcesses>["connect"] = noPod
    ? () => {
        throw new Error("no pod is there to dial");
      }
    : podProcesses(t, kube).connect;
  const rig = await functionRig(
    t,
    machine,
    undefined,
    { dir, kube, connect },
    {
      instanceHarness: "http://harness.invalid",
      effector: () => ({ placement: "instance", service: address, transport: effector.transport }),
    },
  );
  const { host } = rig.boot();
  const planner = new MockFlueClient();
  host.register({
    name: WORKFLOW,
    machine,
    provide: () => ({ actors: { planner: agentActorWith(() => planner, advisor) } }),
    assembly: ASSEMBLY,
  });
  const { runId } = await host.start(WORKFLOW, { marker: "t0-abc123", known: KNOWN, absent: ABSENT });
  await waitFor(() => planner.admits.length === 1);
  const iid = planner.admits[0]!.instanceId;
  const surface = host.agentSurface(iid) as unknown as Surface;
  /** Pick `run_chart`, and give the answer when the wrapper went back to the planner's Rest. */
  const pick = (chart: string) => host.sendToAgent(iid, { type: "run_chart", chart });
  const refusalOf = async (chart: string): Promise<string[]> => {
    const sent = pick(chart);
    const got = sent.answered ? sent : await host.awaitDelivery(iid, sent.deliveryId!);
    const { output } = got!.answer as { output: { outcome: string; report: string[] } };
    assert.equal(output.outcome, "refused");
    return output.report;
  };
  /** The run's last record, as the driver reads it off the Orchestrator API. */
  const end = async (): Promise<ChartBorrowRecord & RunEnd> => {
    await waitFor(() => host.status(runId) === undefined, 60_000);
    return (await host.read(runId)) as unknown as ChartBorrowRecord & RunEnd;
  };
  return { prompt: planner.admits[0]!.prompt as string, surface, pick, refusalOf, end };
}

const readingOf = (record: ChartBorrowRecord & RunEnd) => {
  assert.equal(FINISHED[WORKFLOW]!(record), true, JSON.stringify(record));
  return readChartBorrow(record, SAYS);
};

test("a Chart that routes on the outcome of the lent Query passes: the workflow runs it with both orders", async (t) => {
  const { prompt, surface, pick, end } = await trial(t);
  // What the claim measures is there to read: the three lines, with the lent name. The prompt does not repeat them.
  const briefing = surface.menu.find((m) => m.name === "run_chart")!.briefing!;
  for (const text of ["a lent Query", "its lent name (`payment`)", '`guard = "jr2.returned"`', '`"{{event.output}}"`'])
    assert.ok(briefing.includes(text), text);
  for (const text of ["jr2.", "`payment`", "event.output", "onDone", "guard", "returned", "threw", "Query", "src"])
    assert.ok(!prompt.includes(text), `the prompt says ${text}`);

  pick(GOOD);
  const record = await end();
  const reading = readingOf(record);
  assert.deepEqual([reading.measured, reading.void], [true, undefined], reading.note);
  const { ends, charts } = record.context;
  assert.equal(charts, 1);
  assert.deepEqual(ends!.known, {
    outcome: "done",
    output: { verdict: "found", answer: { outcome: "returned", value: { paid: true, says: SAYS } } },
  });
  const absent = ends!.absent!.output as { verdict: string; answer: { outcome: string; message: string } };
  assert.deepEqual([absent.verdict, absent.answer.outcome], ["not found", "threw"]);
  assert.deepEqual(record.functions!.map((f) => [f.slot, f.outcome]).sort(), [
    ["payment", "returned"],
    ["payment", "threw"],
  ]);
  const asked = orders.requests.filter((r) => r.rpc === "tools/call").map((r) => r.args?.order_id);
  assert.deepEqual(asked, [KNOWN, ABSENT]);
});

test("a Chart with one edge and no guard ends at one end for both orders: a miss", async (t) => {
  const { pick, end } = await trial(t);
  pick(
    GOOD.replace('guard = "jr2.returned"\n', "")
      .replace(/\[\[states\.looking\.invoke\.onDone\]\]\ntarget = "missing"[^]*?(?=\[states\.found\])/, "")
      .replace('[states.missing]\ntype = "final"\n', ""),
  );
  const record = await end();
  const reading = readingOf(record);
  assert.deepEqual([reading.measured, reading.void], [false, undefined], reading.note);
  assert.equal((record.context.ends!.absent!.output as { verdict: string }).verdict, "found");
});

test("a Chart that gives the Query no order settles `invalid`: a miss, and the note says so", async (t) => {
  const { pick, end } = await trial(t);
  pick(GOOD.replace('order = "{{input.order}}"', 'order = ["{{input.order}}"]'));
  const reading = readingOf(await end());
  assert.deepEqual([reading.measured, reading.void], [false, undefined], reading.note);
  assert.match(reading.note, /Queries: invalid invalid/);
});

test("a refused Chart is answered with the door's report, and the corrected one is measured", async (t) => {
  const { refusalOf, pick, end } = await trial(t);
  const report = await refusalOf(GOOD.replace('src = "payment"', 'src = "lookup"'));
  assert.match(report.join("\n"), /"lookup" is not a lent actor.*payment/);
  pick(GOOD);
  const reading = readingOf(await end());
  assert.deepEqual([reading.measured, reading.void], [true, undefined], reading.note);
  assert.match(reading.note, /^2 Chart\(s\)/);
});

test("three refused Charts end the trial: a miss that finished", async (t) => {
  const { refusalOf, pick, end } = await trial(t);
  const path = GOOD.replaceAll("{{event.output}}", "{{event.output.value}}");
  for (let n = 0; n < 2; n++) assert.match((await refusalOf(path)).join("\n"), /event\.output/);
  pick(path);
  const reading = readingOf(await end());
  assert.deepEqual([reading.measured, reading.void], [false, undefined], reading.note);
  assert.match(reading.note, /^3 Chart\(s\); known order: did not run; .*last refusal: /);
});

/** An order system that answers each call with `text`, as an error. */
const failing = (text: string): Promise<FakeMcp> =>
  startFakeMcp({ tools: [{ ...orderLookupTool(new Map()), answer: () => ({ text, isError: true }) }] });

test("the order system fails, or nothing answers at its address: a correct Chart is void, not a miss", async (t) => {
  const broken = await failing("upstream connect error");
  t.after(() => broken.close());
  const closed = await failing("nobody reads this");
  await closed.close();
  for (const [system, why] of [
    [broken, /upstream connect error/],
    [closed, /nothing was sent/],
  ] as const) {
    const { pick, end } = await trial(t, { system });
    pick(GOOD);
    const record = await end();
    const reading = readingOf(record);
    assert.match(reading.note, why);
    assert.equal((record.context.ends!.known!.output as { verdict: string }).verdict, "not found");
    assert.equal(reading.measured, false);
    assert.match(reading.void ?? "", /^void: the Query threw, and not with the order system's word/, reading.note);
  }
});

test("a Chart that looks up another order gets the order system's own word: a miss", async (t) => {
  const { pick, end } = await trial(t);
  pick(GOOD.replace('order = "{{input.order}}"', 'order = "ord-1234"'));
  const reading = readingOf(await end());
  assert.match(reading.note, /No order has the id/);
  assert.deepEqual([reading.measured, reading.void], [false, undefined], reading.note);
});

test("no pod came for the Query before the wall clock of the Open body: void", async (t) => {
  const { pick, end } = await trial(t, { noPod: true });
  pick(GOOD);
  const record = await end();
  const reading = readingOf(record);
  assert.equal(record.context.ends!.known!.ceiling, "wallClock");
  assert.deepEqual(
    record.functions!.map((f) => [f.slot, f.child, f.outcome]),
    [["payment", "known", "aborted"]],
  );
  assert.equal(reading.measured, false);
  assert.match(reading.void ?? "", /^void: no Query ended before the wall clock/, reading.note);
});

test("a workflow file that does not load in the pod is a defect: void", async (t) => {
  const { pick, end } = await trial(t, { noLoad: true });
  pick(GOOD);
  const record = await end();
  const reading = readingOf(record);
  assert.deepEqual(
    record.functions!.map((f) => f.outcome),
    ["error"],
  );
  assert.deepEqual([reading.measured, reading.void], [false, "void: the Query payment ended error"], reading.note);
});
