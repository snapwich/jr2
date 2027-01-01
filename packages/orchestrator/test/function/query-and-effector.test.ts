// A Query in a state of a run, with the real code of each part (ADR-0090): the real `query()` and Machine from a workflow file
// that the Orchestrator and the pod both read, the run host, the ledger, the runner, the program of the pod as a process over
// its mutual TLS, and the Instance Effector as a process over its own. A server of the test gets the requests of the
// Effector. The API server is the suite's fake, and the operator of the tests makes the pods.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { assign, type AnyStateMachine } from "xstate";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { createEffectorClient, EffectorFull } from "../../src/effects/effector-wire.ts";
import { followEffect, http } from "../../src/effects/http-effect.ts";
import { bearer, httpParts, secret, startRequestOf } from "../../src/effects/http-parts.ts";
import { fakeKube } from "../_fake-kube.ts";
import { waitFor } from "../_fixtures.ts";
import { functionRig } from "../_function-host.ts";
import { attribute, telemetry } from "../_telemetry.ts";
import { startInstanceEffector } from "./_effector-process.ts";
import { ASSEMBLY, imageFolder, writeAssembly } from "./_orchestrator.ts";
import { podProcesses } from "./_pod-processes.ts";

const TOKEN = "the-jira-token-0123456789";
const LONG = 30_000;

/** The Instance: its server, its Effector, and an Orchestrator that `boot` starts. */
async function instance(t: TestContext, workflow = "reads") {
  const requests: string[] = [];
  /** What the server answers on the paths of the Workflow "looks". */
  const facts: Record<string, unknown> = {};
  const held: ServerResponse[] = [];
  const json = (res: ServerResponse, status: number, value: unknown, headers = {}): void => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(value));
  };
  /** An MCP server with one tool, which gives its argument back. */
  const mcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") return void res.writeHead(200).end();
    const { id, method, params } = JSON.parse(await text(req));
    if (id === undefined) return void res.writeHead(202).end();
    const result =
      method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: {}, serverInfo: { name: "tracker", version: "1" } }
        : { content: [{ type: "text", text: `${method} ${params.name}: ${params.arguments.text}` }] };
    json(res, 200, { jsonrpc: "2.0", id, result });
  };
  const answer = (req: IncomingMessage, res: ServerResponse): void => {
    requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, {});
    const { pathname, searchParams } = new URL(req.url!, "http://server");
    if (Object.hasOwn(facts, pathname)) return json(res, facts[pathname] === null ? 502 : 200, facts[pathname]);
    switch (pathname) {
      case "/pages": {
        const page = Number(searchParams.get("page"));
        return json(res, 200, { ids: [page * 10, page * 10 + 1], next: page < 3 ? page + 1 : null });
      }
      case "/branch":
        return json(res, 404, { message: "no branch" });
      case "/busy":
        if (requests.length < 3) return json(res, 503, {}, { "retry-after": "0" });
        return json(res, 200, "at last");
      case "/wrong":
        return json(res, 200, { ids: "none" });
      case "/mcp":
        return void mcp(req, res);
      case "/large":
        res.writeHead(200, { "content-type": "text/plain" });
        return void res.end("x".repeat(6 << 20));
      default:
        held.push(res);
    }
  };
  const server = createServer(answer).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const effector = await startInstanceEffector(t, {
    server: new URL(`http://${address}`),
    secret: { name: "jira", value: TOKEN },
  });

  const dir = imageFolder();
  const root = join(dir, ".jr2", "assemblies", ASSEMBLY);
  mkdirSync(root, { recursive: true });
  writeAssembly(root);
  const file = join(root, "workflows", `${workflow}.ts`);
  writeFileSync(file, readFileSync(file, "utf8").replace("127.0.0.1:1", address));
  const { machine } = (await import(file)) as { machine: AnyStateMachine };

  const seen = telemetry();
  const kube = fakeKube();
  const { pods, connect } = podProcesses(t, kube);
  const rig = await functionRig(
    t,
    machine,
    undefined,
    { dir, kube, connect },
    {
      tap: seen.tap,
      effector: () => ({ placement: "instance", service: address, transport: effector.transport }),
    },
  );
  const boot = () => {
    const next = rig.boot();
    next.host.register({ name: workflow, machine, provide: () => ({}), assembly: ASSEMBLY });
    const startWith = async (input: Record<string, unknown>): Promise<string> =>
      (await next.host.start(workflow, input)).runId;
    const start = (what: string): Promise<string> => startWith({ what });
    const outputOf = async (runId: string): Promise<any> => {
      await waitFor(() => next.host.status(runId)?.value === "done", LONG);
      return (next.host.status(runId)!.context as { output: unknown }).output;
    };
    return { ...next, start, startWith, outputOf };
  };
  return { ...rig, seen, boot, pods, requests, facts, held, effector, json, address: `http://${address}` };
}

/** How many outcomes the Effector dropped because the Orchestrator asked for it. */
const drops = ({ effector }: { effector: { log(): string } }): number =>
  effector.log().match(/action=drop effect=\S+ reason=asked/g)?.length ?? 0;

test("a Query reads three pages and combines them: the Effector sends each request with the secret, and no one else has it", async (t) => {
  const i = await instance(t);
  const { host, start, outputOf } = i.boot();
  const runId = await start("pages");
  assert.deepEqual(await outputOf(runId), { outcome: "returned", value: [10, 11, 20, 21, 30, 31] });
  assert.deepEqual(i.requests, ["GET /pages?page=1", "GET /pages?page=2", "GET /pages?page=3"]);
  assert.equal(i.pods.length, 1);
  await waitFor(() => i.kube.object("functions", i.written()[0]!) === undefined);
  assert.ok(!JSON.stringify([host.status(runId), (await i.store.load(runId))!.snapshot]).includes(TOKEN));
  assert.ok(!i.pods[0]!.log().includes(TOKEN));
  await waitFor(() => drops(i) === 3);

  // The metrics and the spans (ADR-0087).
  assert.deepEqual(i.seen.series("jr2_function_ready_seconds"), { "workflow=reads,kind=query": 1 });
  assert.deepEqual(i.seen.series("jr2_query_calls_ended"), { "workflow=reads,kind=http,outcome=response": 3 });
  assert.deepEqual(i.seen.series("jr2_function_refusals"), {});
  const [effect] = i.seen.named("effect query");
  assert.equal(attribute(effect!, "jr2.query.calls"), 3);
  assert.equal(i.seen.named("function wait")[0]!.parentSpanId, effect!.spanId);
  const calls = i.seen.named("call http");
  assert.deepEqual(
    calls.map((s) => [
      s.parentSpanId,
      attribute(s, "jr2.call.name"),
      attribute(s, "jr2.call.outcome"),
      attribute(s, "jr2.call.status"),
    ]),
    [1, 2, 3].map(() => [effect!.spanId, "page", "response", 200]),
  );
  assert.equal(new Set(calls.map((s) => s.spanId)).size, 3);
  // No url, no query parameter and no secret.
  for (const text of ["127.0.0.1", "/pages", TOKEN]) assert.ok(!JSON.stringify(i.seen.spans).includes(text), text);
});

test("a drop that is sent two times leaves nothing in the Effector: the call can be found no more, and it is made again", async (t) => {
  const i = await instance(t);
  const port = createEffectorClient({ transport: i.effector.transport });
  const { signal } = new AbortController();
  const url = `${i.address}/pages?page=1`;
  const get = startRequestOf(httpParts({ method: "GET", url }), {});
  for (const made of [1, 2]) {
    const { replica } = await port.start("e1", get, signal);
    assert.equal((await port.poll(replica, "e1", signal)).state, "settled");
    assert.equal(i.requests.length, made);
    assert.deepEqual([await port.drop("e1", signal), await port.drop("e1", signal)], [true, true]);
    assert.equal(await port.find("e1", signal), undefined);
  }
});

test("the outcome of an http state goes out of the Effector after its settled row is saved", async (t) => {
  const i = await instance(t);
  const read = http({
    method: "GET",
    url: `${i.address}/pages?page=1`,
    auth: bearer(secret("jira")),
  });
  const machine = jr2Setup({ types: {} as { context: { ids?: unknown } }, actors: { read } }).createMachine({
    id: "one",
    context: {},
    initial: "reading",
    states: {
      reading: {
        invoke: {
          src: "read",
          onDone: { target: "done", actions: assign({ ids: ({ event }) => event.output }) },
        },
      },
      done: {},
    },
  });
  const { host } = i.boot();
  host.register({ name: "one", machine, provide: () => ({}) });
  const { runId } = await host.start("one");
  await waitFor(() => host.status(runId)?.value === "done", LONG);
  await waitFor(() => drops(i) === 1);
  const { effects } = (await i.store.load(runId))!.snapshot as { effects: Record<string, { state: string }> };
  const [[id, row]] = Object.entries(effects) as [[string, { state: string }]];
  assert.equal(row.state, "settled");
  const port = createEffectorClient({ transport: i.effector.transport });
  assert.equal(await port.find(id, new AbortController().signal), undefined);
});

test("the Effector starts nothing above its bound on the answers, and a call that waited goes out when one is dropped", async (t) => {
  const i = await instance(t);
  const port = createEffectorClient({ transport: i.effector.transport });
  const { signal } = new AbortController();
  const large = httpParts({
    method: "GET",
    url: `${i.address}/held`,
    auth: bearer(secret("jira")),
    maxBody: 16 << 20,
  });
  const get = startRequestOf(large, {});
  // 512 MiB have a place for 30 answers of 16 MiB and what the Effector keeps with each one.
  await Promise.all(Array.from({ length: 30 }, (_, n) => port.start(`e${n}`, get, signal)));
  await waitFor(() => i.held.length === 30);
  await assert.rejects(port.start("e30", get, signal), (err) => {
    assert.ok(err instanceof EffectorFull);
    assert.match(err.message, /at their bound of 512 MiB together/);
    return true;
  });
  const waits: (string | undefined)[] = [];
  const last = followEffect(port, {
    id: "e30",
    idempotent: false,
    signal,
    request: () => get,
    waits: (reason) => waits.push(reason),
  });
  await waitFor(() => waits.length > 0);
  assert.match(waits[0]!, /at their bound/);
  i.json(i.held[0]!, 200, "small");
  await waitFor(() => i.held.length === 31);
  await waitFor(() => waits.at(-1) === undefined);
  i.json(i.held[30]!, 200, "last");
  assert.equal(((await last) as { outcome: string }).outcome, "response");
});

test("a failure of a call is the function's: a 404 as data, a 503 and `retry`, a body that the schema refuses, and one that is cut", async (t) => {
  const i = await instance(t);
  const { start, outputOf } = i.boot();
  const of = async (what: string): Promise<any> => {
    i.requests.length = 0;
    return outputOf(await start(what));
  };
  assert.deepEqual(await of("absent"), {
    outcome: "returned",
    value: { status: 404, body: JSON.stringify({ message: "no branch" }) },
  });
  assert.deepEqual(await of("busy"), { outcome: "returned", value: '"at last"' });
  // A call that retry() sends again counts again, and each status is a response.
  assert.deepEqual(i.seen.series("jr2_query_calls_ended"), { "workflow=reads,kind=http,outcome=response": 4 });
  assert.deepEqual(
    i.seen.named("call http").map((s) => attribute(s, "jr2.call.status")),
    [404, 503, 503, 200],
  );
  assert.equal(i.requests.length, 3, "two 503 and the good one: jr2 itself tries none again");
  const wrong = await of("wrong");
  assert.equal(wrong.outcome, "threw");
  assert.equal(attribute(i.seen.named("effect query").at(-1)!, "error.type"), "threw");
  assert.match(wrong.message, /calls\.wrong: the output schema refused the body — ids: /);
  assert.equal(i.requests.length, 1);
  const refused = await of("refused");
  assert.match(refused.message, /^calls\.page: http "page": its input does not match/, "the name of the call one time");
  assert.equal(i.requests.length, 0);
  // The definition raises the bound of the body from 4 MiB, and the whole body comes over the two wires.
  const large = await of("large");
  assert.equal(large.value.whole, 6 << 20);
  assert.match(large.value.cut, /longer than maxBody \(4194304 bytes\)/);
});

test("a call of an MCP tool: its span is `call mcp`, with no argument and no text of the tool (ADR-0087)", async (t) => {
  const i = await instance(t);
  const { start, outputOf } = i.boot();
  assert.deepEqual(await outputOf(await start("search")), { outcome: "returned", value: "tools/call search: a word" });
  assert.deepEqual(i.seen.series("jr2_query_calls_ended"), { "workflow=reads,kind=mcp,outcome=returned": 1 });
  const [call, ...others] = i.seen.named("call mcp");
  assert.deepEqual(others, []);
  assert.deepEqual(
    ["jr2.call.name", "jr2.call.outcome", "jr2.call.status"].map((name) => attribute(call!, name)),
    ["search", "returned", undefined],
  );
  assert.equal(call!.parentSpanId, i.seen.named("effect query")[0]!.spanId);
  for (const word of ["a word", "/mcp", TOKEN]) assert.ok(!JSON.stringify(i.seen.spans).includes(word), word);
});

test("a pod that dies: the whole function runs again in a new pod and makes its call again", async (t) => {
  const i = await instance(t);
  const { host, start, outputOf } = i.boot();
  const runId = await start("held");
  await waitFor(() => i.held.length === 1, LONG);
  i.pods[0]!.process.kill("SIGKILL");
  i.kube.setStatus("functions", i.written()[0]!, {
    phase: "Lost",
    lost: { pod: "query", name: i.written()[0]!, reason: "Evicted", message: "the node went" },
  });
  await waitFor(() => i.held.length === 2, LONG);
  // The Effector still has the call of the first run, and its answer goes to nobody.
  i.json(i.held[0]!, 200, "first");
  i.json(i.held[1]!, 200, "second");
  assert.deepEqual(await outputOf(runId), { outcome: "returned", value: '"second"' });
  const ends = { "workflow=reads,kind=http,outcome=aborted": 1, "workflow=reads,kind=http,outcome=response": 1 };
  assert.deepEqual(i.seen.series("jr2_query_calls_ended"), ends);
  assert.deepEqual(i.seen.series("jr2_function_ready_seconds"), { "workflow=reads,kind=query": 1 });
  assert.equal(attribute(i.seen.named("effect query")[0]!, "jr2.query.calls"), 2);
  assert.equal(i.written().length, 2);
  assert.equal(host.status(runId)!.value, "done");
});

test("a restart of the Orchestrator during a call: the function and the call go on, and the request goes out one time", async (t) => {
  const i = await instance(t);
  const first = i.boot();
  const runId = await first.start("held");
  await waitFor(() => i.held.length === 1, LONG);
  first.functions.stop();
  await first.host.stop(runId);
  const next = i.boot();
  await next.host.restore();
  i.json(i.held[0]!, 200, "one");
  assert.deepEqual(await next.outputOf(runId), { outcome: "returned", value: '"one"' });
  assert.deepEqual([i.held.length, i.pods.length], [1, 1]);
  assert.deepEqual(i.seen.series("jr2_query_calls_ended"), { "workflow=reads,kind=http,outcome=response": 1 });
  assert.deepEqual(i.seen.series("jr2_function_ready_seconds"), { "workflow=reads,kind=query": 1 });
});

test("the exit of the state ends the function and its pod's object, and the Machine hears nothing of it", async (t) => {
  const i = await instance(t);
  const { host, start } = i.boot();
  const runId = await start("held");
  await waitFor(() => i.held.length === 1, LONG);
  host.sendToGate(runId, "leaving", { type: "leave" } as never);
  await waitFor(() => i.kube.object("functions", i.written()[0]!) === undefined);
  i.json(i.held[0]!, 200, "late");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const { value, context } = host.status(runId)!;
  assert.deepEqual([value, (context as { output?: unknown }).output], ["left", undefined]);
  assert.deepEqual(i.seen.series("jr2_query_calls_ended"), { "workflow=reads,kind=http,outcome=aborted": 1 });
  assert.equal(attribute(i.seen.named("effect query")[0]!, "jr2.query.calls"), 1);
  // The call was in flight at the end of the function, and its outcome goes when it settled.
  await waitFor(() => drops(i) === 1);
});

test("a look and a Source read with a Query, each in a pod of its own through the real Effector: `relook()` makes the look read again, and the Pool claims the items of the value", async (t) => {
  const i = await instance(t, "looks");
  i.facts["/reviews"] = ["commented"];
  i.facts["/checks"] = { green: true };
  i.facts["/issues"] = [1, 2];
  const { host, start } = i.boot();
  const runId = await start("");
  const look = () => host.gateInbox(() => true)[0]?.look;
  await waitFor(() => look()?.last !== undefined, LONG);
  assert.deepEqual([look()!.last!.outcome, look()!.last!.cause, look()!.failed], ["passed", "start", 0]);
  assert.equal(host.status(runId)!.value, "reviewing", "the reviews do not approve it yet");

  const deliver = (delivery: string) =>
    host.deliverHook({
      hook: "forge",
      kind: "gitlab",
      key: "merge_request.approved",
      delivery,
      payload: {},
      caller: { via: "hook", name: "forge" },
      may: () => true,
    });
  // The service that a call reads is down: the function throws, and the read failed.
  i.facts["/checks"] = null;
  const relooked = [{ run: runId, workflow: "looks", gate: "review" }];
  assert.deepEqual((await deliver("d1")).relooked, relooked);
  await waitFor(() => look()?.failed === 1, LONG);
  assert.match(look()!.last!.reason!, /calls\.checks: .*502/);
  assert.equal(look()!.last!.cause, "relook");

  i.facts["/checks"] = { green: true };
  i.facts["/reviews"] = ["commented", "approved"];
  assert.deepEqual((await deliver("d2")).relooked, relooked);
  await waitFor(() => host.status(runId)?.value === "done", LONG);
  assert.deepEqual((host.status(runId)!.context as { items: unknown }).items, { "n-1": 10, "n-2": 20 });
  // Three reads of the look. The Source reads at its start and after each worker.
  assert.equal(i.requests.filter((r) => r === "GET /reviews").length, 3);
  assert.equal(i.pods.length, i.requests.length - 3);
  assert.deepEqual(
    [...new Set(host.status(runId)!.functions!.map((f) => `${f.slot} in ${f.child}: ${f.outcome}`))],
    ["look in review: returned", "look in review: threw", "read in issues: returned"],
  );
  // The metrics and the spans of the reads (ADR-0087), each one through the real event.
  const of = "workflow=looks";
  assert.deepEqual(i.seen.series("jr2_reads_ended"), {
    [`${of},kind=look,cause=start,outcome=passed`]: 1,
    [`${of},kind=look,cause=relook,outcome=failed`]: 1,
    [`${of},kind=look,cause=relook,outcome=passed`]: 1,
    [`${of},kind=source,cause=start,outcome=passed`]: 1,
    [`${of},kind=source,cause=settled,outcome=passed`]: i.pods.length - 4,
  });
  assert.deepEqual(i.seen.series("jr2_pools_ended"), { [`${of},status=drained`]: 1 });
  assert.deepEqual(i.seen.series("jr2_effects_ended"), {
    [`${of},kind=query,outcome=returned`]: i.pods.length - 1,
    [`${of},kind=query,outcome=threw`]: 1,
  });
  assert.deepEqual(i.seen.series("jr2_function_ready_seconds"), { [`${of},kind=query`]: i.pods.length });
  // The read that failed made its two calls at one time. When the 502 of the checks comes first, the function throws while
  // the call for the reviews has no answer yet, and that call ends `aborted`: the service got its request all the same.
  const calls = i.seen.series("jr2_query_calls_ended");
  const abortedCalls = calls[`${of},kind=http,outcome=aborted`] ?? 0;
  assert.ok(abortedCalls <= 1, `at most the one call beside the 502 is aborted, and ${abortedCalls} are`);
  assert.deepEqual(calls, {
    [`${of},kind=http,outcome=response`]: i.requests.length - abortedCalls,
    ...(abortedCalls > 0 ? { [`${of},kind=http,outcome=aborted`]: abortedCalls } : {}),
  });
  const effects = new Set(i.seen.named("effect query").map((s) => s.spanId));
  assert.equal(effects.size, i.pods.length);
  assert.ok(i.seen.named("call http").every((s) => effects.has(s.parentSpanId!)));
  await waitFor(() => i.written().every((name) => i.kube.object("functions", name) === undefined));
});

test("a Gate that closes while its look reads: the run goes on, the read ends in the pod, and the Effector drops its call", async (t) => {
  const i = await instance(t, "looks");
  i.facts["/reviews"] = ["commented"];
  i.facts["/issues"] = [];
  const { host, start } = i.boot();
  const runId = await start("");
  // The server holds the call of the checks.
  await waitFor(() => i.held.length === 1, LONG);
  host.sendToGate(runId, "review", { type: "ready" });
  await waitFor(() => i.kube.object("functions", i.written()[0]!) === undefined);
  i.json(i.held[0]!, 200, { green: true });
  await waitFor(() => host.status(runId)?.value === "done", LONG);
  const { fault, functions } = host.status(runId)!;
  assert.deepEqual([fault, functions!.map((f) => f.outcome)], [undefined, ["aborted", "returned"]]);
  await waitFor(() => drops(i) === i.requests.length);
});

/** A Chart that runs the lent Query two times, and gives both outputs. */
const TWO_READS = `
initial = "first"
[states.first.invoke]
src = "ids"
input = { from = 1 }
[[states.first.invoke.onDone]]
guard = "jr2.returned"
target = "second"
actions = [{ type = "set", path = "first", from = "{{event.output}}" }]
[[states.first.invoke.onDone]]
target = "bad"
[states.second.invoke]
src = "ids"
input = { from = "{{input.topic}}", most = 1 }
[[states.second.invoke.onDone]]
guard = { not = "jr2.returned" }
target = "good"
actions = [{ type = "set", path = "second", from = "{{event.output}}" }]
[[states.second.invoke.onDone]]
target = "bad"
[states.good]
type = "final"
entry = [{ type = "set", path = "end", from = ["{{context.first}}", "{{context.second}}"] }]
[states.bad]
type = "final"
[output]
end = "{{context.end}}"
`;

test("a Chart runs a lent Query: the function of the author makes the calls, and an input that its schema refuses is `invalid` with no pod", async (t) => {
  const i = await instance(t, "charted");
  const { host, startWith } = i.boot();
  const runId = await startWith({ chart: TWO_READS, topic: "no number" });
  await waitFor(() => host.status(runId)?.value === "done", LONG);
  const { result } = host.status(runId)!.context as { result: any };
  assert.equal(result.outcome, "done", JSON.stringify(result));
  const [first, second] = result.output.end;
  assert.deepEqual(first, { outcome: "returned", value: [10, 11, 20, 21] });
  assert.equal(second.outcome, "invalid");
  assert.match(second.message, /the input schema refused it — from: .*expected number/);
  assert.deepEqual(i.requests, ["GET /pages?page=1", "GET /pages?page=2"]);
  assert.deepEqual([i.pods.length, i.written().length], [1, 1]);
  assert.deepEqual(
    host.status(runId)!.functions!.map(({ slot, child, outcome }) => [slot, child, outcome]),
    [
      ["ids", "0.charted.running", "returned"],
      ["ids", "0.charted.running", "invalid"],
    ],
  );
  // A function that a Chart runs has the metrics and the spans of each other one (ADR-0087), and its Workflow is a fixed name.
  const of = "workflow=charted,kind=query";
  assert.deepEqual(i.seen.series("jr2_effects_ended"), { [`${of},outcome=returned`]: 1, [`${of},outcome=invalid`]: 1 });
  assert.deepEqual(i.seen.series("jr2_function_ready_seconds"), { [of]: 1 });
  assert.deepEqual(i.seen.series("jr2_query_calls_ended"), { "workflow=charted,kind=http,outcome=response": 2 });
  const [ran] = i.seen.named("effect query");
  assert.deepEqual(
    [...i.seen.named("function wait"), ...i.seen.named("call http")].map((s) => s.parentSpanId),
    [1, 2, 3].map(() => ran!.spanId),
  );
});

test("a Chart waits at a lent Gate whose look is a Query, and then runs a lent Pool whose Source reads with one: the reads are those of the author, and their metrics have the name of the Workflow", async (t) => {
  const i = await instance(t, "charted-reads");
  i.facts["/reviews"] = ["commented"];
  i.facts["/issues"] = [1, 2];
  const { host, startWith } = i.boot();
  const chartOf = (label: string) => `
initial = "waiting"
[events.ready.input]
type = "object"
required = ["by"]
[events.ready.input.properties.by]
type = "string"
[states.waiting.invoke]
src = "review"
input = { gate = "approval", meta = { label = "${label}" } }
[states.waiting.on.ready]
target = "draining"
actions = [{ type = "set", path = "by", from = "{{event.by}}" }]
[states.draining.invoke]
src = "issues"
[[states.draining.invoke.onDone]]
target = "good"
actions = [{ type = "set", path = "drained", from = "{{event.output}}" }]
[states.good]
type = "final"
[output]
by = "{{context.by}}"
drained = "{{context.drained}}"
`;
  const runId = await startWith({ chart: chartOf("approved") });
  const entry = (run = runId) => host.gateInbox(() => true).find((e) => e.runId === run);
  await waitFor(() => entry()?.look?.last !== undefined, LONG);
  assert.deepEqual([entry()!.look!.last!.outcome, entry()!.look!.failed], ["passed", 0]);
  i.facts["/reviews"] = ["approved"];
  const { relooked } = await host.deliverHook({
    hook: "forge",
    kind: "gitlab",
    key: "merge_request.approved",
    delivery: "d1",
    payload: {},
    caller: { via: "hook", name: "forge" },
    may: () => true,
  });
  assert.deepEqual(relooked, [{ run: runId, workflow: "charted-reads", gate: entry()!.gate }]);
  await waitFor(() => host.status(runId)?.value === "done", LONG);
  const { result } = host.status(runId)!.context as { result: any };
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(result.output.by, "the look");
  assert.deepEqual([result.output.drained.status, result.output.drained.items], ["drained", { "n-1": 10, "n-2": 20 }]);
  const of = "workflow=charted-reads";
  const reads = i.seen.series("jr2_reads_ended");
  assert.equal(reads[`${of},kind=look,cause=start,outcome=passed`], 1);
  assert.equal(reads[`${of},kind=look,cause=relook,outcome=passed`], 1);
  assert.equal(reads[`${of},kind=source,cause=start,outcome=passed`], 1);
  assert.deepEqual(i.seen.series("jr2_pools_ended"), { [`${of},status=drained`]: 1 });
  assert.deepEqual(
    [...new Set(host.status(runId)!.functions!.map((f) => `${f.slot} in ${f.child}: ${f.outcome}`))],
    ["look in 0.charted-reads.running/waiting: returned", "read in 0.charted-reads.running/0.body.draining: returned"],
  );
  // A word of the Chart that the `input` schema refuses is a failed read of the look, and starts nothing.
  const pods = i.pods.length;
  const wrong = await startWith({ chart: chartOf("more than twenty characters") });
  await waitFor(() => entry(wrong)?.look?.failed === 1, LONG);
  assert.match(entry(wrong)!.look!.last!.reason!, /the input schema refused it — label: /);
  assert.equal(i.pods.length, pods);
  await host.stop(wrong);
});

test("a Chart that names a Query that is not lent, or a key that the schema does not have, runs nothing", async (t) => {
  const i = await instance(t, "charted");
  const { startWith } = i.boot();
  const chart = (invoke: string) =>
    `initial = "a"\n[states.a.invoke]\n${invoke}\nonDone = "b"\n[states.b]\ntype = "final"\n`;
  for (const [invoke, why] of [
    ['src = "hidden"', /"hidden" is not a lent actor or an Agent of this Chart; lent: ids \(Effect\)/],
    ['src = "ids"\ninput = { from = 1, url = "http://x" }', /takes from, and optionally most; not its input: url/],
  ] as const) {
    await assert.rejects(startWith({ chart: chart(invoke), topic: "" }), why);
  }
  assert.deepEqual([i.pods.length, i.requests.length], [0, 0]);
});
