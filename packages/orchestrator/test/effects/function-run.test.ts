// The runner of a function (ADR-0090) against a pod on loopback: the real TLS of the wire (ADR-0058), the real codec, the real
// port of the Function objects on the suite's fake API server, and the real archive of an Assembly. The pod and the operator
// are those of `_function-pod.ts`.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { connect as tcpConnect } from "node:net";
import { z } from "zod";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { functionTrees } from "../../src/assembly/function-tree.ts";
import { unpackAssembly } from "../../src/assembly/assembly-tar.ts";
import { kubeClient } from "../../src/cluster/kube-client.ts";
import { functionKey } from "../../src/cluster/function-key.ts";
import { kubeFunctions } from "../../src/cluster/function-kube.ts";
import { functionName, functionValue } from "../../src/cluster/function-object.ts";
import { FunctionValueFault, openFunction } from "../../src/effects/function-client.ts";
import {
  FunctionDefect,
  runFunction,
  type FunctionAnswer,
  type FunctionPlace,
  type FunctionReport,
  type FunctionRequest,
  type FunctionRunOptions,
  type QueryRunOptions,
  type ScriptRunOptions,
} from "../../src/effects/function-run.ts";
import { encodeFrame, MAX_VALUE_BYTES } from "../../src/effects/function-wire.ts";
import { podBytes } from "../../src/effects/pod-bytes.ts";
import { scriptBounds } from "../../src/effects/script-bounds.ts";
import { queryBounds } from "../../src/effects/query-bounds.ts";
import { fakeKube } from "../_fake-kube.ts";
import { functionPod, podOperator, type PodOptions } from "../_function-pod.ts";

const SIGNING_KEY = Buffer.alloc(32, 7);
const ASSEMBLY = "0123456789ab";
const until = async (what: () => boolean): Promise<void> => {
  for (let n = 0; !what(); n++) {
    if (n > 1000) throw new Error(`it did not come: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

async function instance(t: TestContext, options?: (n: number, name: string) => PodOptions | "wait") {
  const dir = await mkdtemp(join(tmpdir(), "jr2-function-"));
  const root = join(dir, ".jr2", "assemblies", ASSEMBLY);
  await mkdir(join(root, "workflows"), { recursive: true });
  await mkdir(join(root, "images"));
  await writeFile(join(root, "workflows", "a.ts"), "export default 1;\n");
  await writeFile(join(root, "images", "Dockerfile"), "FROM x\n");
  await writeFile(join(root, "jr2.config.ts"), "export default {};\n");
  const kube = fakeKube();
  const operator = podOperator(kube, options);
  const client = kubeClient({ baseUrl: "http://kube", token: async () => kube.token, fetch: kube.fetch });
  const port = () => kubeFunctions({ namespace: "ns", client, signingKey: SIGNING_KEY, backoffMs: 5, log: () => {} });
  const pods = port();
  const stopping = new AbortController();
  t.after(() => {
    stopping.abort(new Error("the test ended"));
    pods.stop();
    operator.close();
  });
  const limits = { maxQueryPods: 16, queryPodStartsPerSecond: 1000 };
  const parts = {
    pods,
    bounds: queryBounds(() => limits),
    podBytes: podBytes(),
    scripts: scriptBounds(),
    stopping: stopping.signal,
    tree: functionTrees(dir),
    connect: operator.connect,
    times: { dialAgain: 5, dialAgainMost: 20, dialFor: 300, podEndsWithin: 50, keptResult: 5_000 },
  };
  const told: FunctionReport[] = [];
  const asked: FunctionRequest[] = [];
  const ended: string[] = [];
  const exit = new AbortController();
  const shared = (answer: (r: FunctionRequest) => FunctionAnswer | Promise<FunctionAnswer>) => ({
    id: "effect-1",
    run: "run-1",
    address: { file: "workflows/a.ts", path: [{ actor: "look" }] },
    assembly: ASSEMBLY,
    input: undefined as unknown,
    output: z.unknown() as z.ZodType,
    timeoutMs: 20_000,
    signal: exit.signal,
    report: (r: FunctionReport): void => void told.push(r),
    handler: {
      ask: async (r: FunctionRequest) => {
        asked.push(r);
        return answer(r);
      },
      end: async (id: string) => void ended.push(id),
    },
  });
  type Answer = Parameters<typeof shared>[0];
  const none: Answer = () => ({ refused: "no" });
  const query = (o: Partial<QueryRunOptions> = {}, answer: Answer = none): FunctionRunOptions => ({
    kind: "query",
    maxCalls: 1000,
    ...shared(answer),
    ...o,
  });
  const script = (o: Partial<ScriptRunOptions> = {}, answer: Answer = none): FunctionRunOptions => ({
    kind: "script",
    idempotent: false,
    pin: false,
    cwd: "/work/app",
    workspace: { name: "ws-1", uid: "uid-ws-1", selection: { assembly: ASSEMBLY }, levels: { kernel: ["own"] } },
    ...shared(answer),
    ...o,
  });
  const events = () => told.map((r) => r.event);
  const objects = (): string[] =>
    kube.writes.filter((w) => w.method === "POST").map((w) => (w.body as { metadata: { name: string } }).metadata.name);
  const places = (): FunctionPlace[] => told.flatMap((r) => ("place" in r && r.place !== undefined ? [r.place] : []));
  return { kube, operator, parts, port, limits, told, asked, ended, exit, query, script, events, objects, places };
}
const effect = (name: string) => ({ call: "effect", name }) as const;
const program = (...argv: string[]) => ({ call: "program", argv, timeoutMs: 1000, maxOutput: 1024 }) as const;
const exited = (stdout: string): FunctionAnswer => ({
  answer: { call: "program", outcome: "exited", code: 0, stdout: stdout.length, stderr: 0, cut: false },
  body: Buffer.from(stdout),
});

test("a Query gets its input and the tree without images/ and jr2.config.ts, makes a call, and returns a checked value; its object goes (ADR-0069, ADR-0090)", async (t) => {
  const i = await instance(t, () => ({
    fn: async (f) => {
      f.feed("one line");
      const { head, body } = await f.ask(effect("runs"), '{"page":1}');
      return { input: JSON.parse(f.input), head, body: JSON.parse(Buffer.from(body).toString()) };
    },
  }));
  const output = await runFunction(
    i.parts,
    i.query({ input: { pr: 7 } }, () => ({ answer: { call: "effect" }, body: Buffer.from('{"outcome":"response"}') })),
  );
  const answer = { frame: "answer", request: 1, answer: { call: "effect" } };
  assert.deepEqual(output, {
    outcome: "returned",
    value: { input: { pr: 7 }, head: answer, body: { outcome: "response" } },
  });
  assert.deepEqual(
    i.events().filter((e) => e !== "waits"),
    ["pod", "started", "feed", "ended"],
  );
  assert.equal(Buffer.from(i.asked[0]!.body).toString(), '{"page":1}');
  assert.deepEqual([i.asked[0]!.function, i.asked[0]!.request, i.asked[0]!.again], ["effect-1", 1, false]);
  assert.deepEqual(i.ended, ["effect-1"]);
  const pod = i.operator.pod(1);
  await until(() => pod.seen.includes("end"));
  assert.deepEqual(pod.seen, ["start", "tree", "tree-end", "answer", "end"]);
  const got = join(await mkdtemp(join(tmpdir(), "jr2-tree-")), "t");
  await unpackAssembly(pod.tree(), got);
  assert.deepEqual((await readdir(got, { recursive: true })).sort(), ["workflows", "workflows/a.ts"]);
  await until(() => i.kube.object("functions", i.objects()[0]!) === undefined);
  const { spec } = i.kube.writes[0]!.body;
  assert.deepEqual(spec.query, { assembly: ASSEMBLY, deadlineSeconds: 620 });
});

test("a dialer with another key, and one with no key, get no value; the Orchestrator's own key gets it (ADR-0058)", async (t) => {
  const name = functionName("query");
  const own = functionKey(SIGNING_KEY, name);
  const value = functionValue();
  const pod = await functionPod({ orchestratorKey: own.publicKey, value }, {});
  t.after(pod.close);
  const dial = (key: typeof own) =>
    openFunction(
      { name, ip: "10.0.0.1", value, own: key },
      { signal: new AbortController().signal, connect: () => tcpConnect(pod.port, "127.0.0.1") },
    );
  await assert.rejects(dial(functionKey(SIGNING_KEY, functionName("query"))), FunctionValueFault);
  await assert.rejects(dial(makeKeyCert()), FunctionValueFault);
  const bare = connect({ port: pod.port, host: "127.0.0.1", rejectUnauthorized: false });
  let bytes = 0;
  bare.on("data", (b: Buffer) => (bytes += b.length));
  bare.on("error", () => {});
  await new Promise((resolve) => bare.on("close", resolve));
  assert.equal(bytes, 0);
  assert.deepEqual(pod.received, []);
  const conn = await dial(own);
  conn.destroy();
});

for (const [what, value] of [
  ["no value", null],
  ["another value", "0".repeat(64)],
  ["a part of a value", "0".repeat(32)],
] as const) {
  test(`a pod that gives ${what} gets no byte, and the Query runs in a new pod (ADR-0058)`, async (t) => {
    const i = await instance(t, (n) => (n === 1 ? { value } : { fn: async () => "ok" }));
    const parts = { ...i.parts, times: { ...i.parts.times, valueWithin: 500 } };
    assert.deepEqual(await runFunction(parts, i.query()), { outcome: "returned", value: "ok" });
    assert.deepEqual(i.operator.pod(1).received, [0]);
    const refusals = i.told.filter((r) => r.event === "refusal");
    assert.deepEqual(
      refusals.map((r) => r.reason),
      ["value"],
    );
    assert.equal(new Set(i.objects()).size, 2);
  });
}

test("an address that is no IP address is not dialed (ADR-0058)", async () => {
  const own = makeKeyCert();
  const connect = (): never => assert.fail("it dialed");
  const pod = { name: "x", ip: "evil.example.com", value: functionValue(), own };
  await assert.rejects(openFunction(pod, { signal: new AbortController().signal, connect }), /no IP address/);
});

test("the outcomes of a function: threw, and invalid for a value that the schema refuses, that is no plain tree, that is absent or that is too large", async (t) => {
  const values: unknown[] = [1, JSON.parse('{"a":{"constructor":1}}'), undefined, "x".repeat(MAX_VALUE_BYTES - 2)];
  const i = await instance(t, (n) => ({
    fn: async (f) => {
      if (n === 1) throw new Error("not green");
      if (n === 6) f.raw(Buffer.from([0, 0, 0, 2, 0, 0, 0, 0, 0x7b, 0x7d]));
      return values[n - 2];
    },
  }));
  assert.deepEqual(await runFunction(i.parts, i.query()), { outcome: "threw", message: "not green" });
  const said: string[] = [];
  for (const id of ["b", "c", "d"]) {
    const output = i.query({ id, output: z.strictObject({ a: z.unknown() }) });
    const got = await runFunction(i.parts, output);
    assert.equal(got.outcome, "invalid");
    said.push((got as { message: string }).message);
  }
  assert.match(said[0]!, /the output schema refused the value of the function/);
  assert.match(said[1]!, /the value has the key constructor/);
  assert.match(said[2]!, /not JSON/);
  // The pod can send a body of 1 MiB, and the value that the schema gives has the bound too.
  const large = i.query({ id: "e", output: z.string().transform((s) => `${s}!!`) });
  assert.match(((await runFunction(i.parts, large)) as { message: string }).message, /at most 1048576/);
  const broken = await runFunction(i.parts, i.query({ id: "f" }));
  assert.equal(broken.outcome, "unknown");
  assert.match((broken as { reason: string }).reason, /broke a rule of the wire: no shape takes a head/);
  assert.equal(i.objects().length, 6, "a pod that broke a rule gets no other run");
});

test("a lost query pod: the whole Query runs again, 3 times in all, and then the outcome is unknown", async (t) => {
  const i = await instance(t, () => ({
    fn: async (f) => {
      await f.ask(effect("runs"));
      return new Promise(() => {});
    },
  }));
  const running = runFunction(
    i.parts,
    i.query({}, () => ({ answer: { call: "effect" }, body: Buffer.from("{}") })),
  );
  for (let n = 1; n <= 3; n++) {
    await until(() => i.asked.length === n);
    assert.equal(i.ended.length, n - 1, "the handler ends a lost run before the next one starts");
    i.operator.lose(i.operator.names()[n - 1]!);
  }
  const output = await running;
  assert.equal(output.outcome, "unknown");
  assert.match((output as { reason: string }).reason, /each of 3 runs was lost.*Evicted: gone/);
  assert.deepEqual(
    i.asked.map((r) => [r.function, r.run, r.request]),
    [
      ["effect-1", 1, 1],
      ["effect-1.2", 2, 1],
      ["effect-1.3", 3, 1],
    ],
  );
  assert.deepEqual(i.ended, ["effect-1", "effect-1.2", "effect-1.3"]);
  assert.equal(new Set(i.objects()).size, 3);
  await until(() => i.objects().every((name) => i.kube.object("functions", name) === undefined));
});

test("a Script in a lost pod ends unknown and runs no other time; an idempotent one runs again after the handler ended the lost programs", async (t) => {
  const i = await instance(t, (n) => ({
    fn: async (f) => {
      await f.ask(program("npm", "test"));
      return n < 3 ? new Promise(() => {}) : f.cwd;
    },
  }));
  const plain = runFunction(
    i.parts,
    i.script({}, () => exited("ok")),
  );
  await until(() => i.asked.length === 1);
  i.operator.lose(i.operator.names()[0]!);
  assert.equal((await plain).outcome, "unknown");
  assert.deepEqual(i.ended, ["effect-1"]);
  assert.equal(i.objects().length, 1);

  const again = runFunction(
    i.parts,
    i.script({ id: "effect-2", idempotent: true }, () => exited("ok")),
  );
  await until(() => i.asked.length === 2);
  i.operator.lose(i.operator.names()[1]!);
  assert.deepEqual(await again, { outcome: "returned", value: "/work/app" });
  assert.deepEqual(i.ended, ["effect-1", "effect-2", "effect-2.2"]);
});

test("when the handler cannot tell how a program ended, a Script is unknown; when it cannot end the programs, no next run starts", async (t) => {
  const i = await instance(t, () => ({ fn: async (f) => void (await f.ask(program("a"))) }));
  const answer = (): FunctionAnswer => ({ unknown: "the Harness was lost" });
  const first = await runFunction(i.parts, i.script({}, answer));
  assert.match((first as { reason: string }).reason, /request 1 .*the Harness was lost/);
  const o = i.script({ id: "effect-2", idempotent: true }, answer);
  const end = (): Promise<void> => Promise.reject(new Error("no Harness"));
  const second = await runFunction(i.parts, { ...o, handler: { ...o.handler, end } });
  assert.match((second as { reason: string }).reason, /jr2 could not end its programs: no Harness/);
  assert.equal(i.asked.length, 2);
  const third = await runFunction(i.parts, i.script({ id: "effect-3", idempotent: true }, answer));
  assert.match((third as { reason: string }).reason, /each of 3 runs was lost/);
  // The Scripts with no `pin` of a Workspace share one pod, and a function that ends leaves it there.
  assert.equal(i.objects().length, 1);
});

test("a connection that breaks: the runner attaches, follows the program that runs, and gives its answer one time", async (t) => {
  const i = await instance(t, () => ({
    fn: async (f) => {
      const first = f.ask(program("slow"));
      await until(() => i.asked.length === 1);
      f.cut();
      const { body } = await first;
      return Buffer.from(body).toString();
    },
  }));
  let done!: (a: FunctionAnswer) => void;
  const answer = new Promise<FunctionAnswer>((resolve) => (done = resolve));
  const running = runFunction(
    i.parts,
    i.script({}, () => answer),
  );
  await until(() => i.operator.pod(1)?.seen.includes("attach") === true);
  done(exited("ok"));
  assert.deepEqual(await running, { outcome: "returned", value: "ok" });
  assert.equal(i.asked.length, 1);
  assert.deepEqual(
    i.places().map((p) => p.run),
    [1, 1],
  );
});

test("a pod that no longer holds a Script that started gives unknown", async (t) => {
  const i = await instance(t, () => ({
    forgets: true,
    fn: async (f) => {
      await f.ask(program("a"));
      f.cut();
    },
  }));
  const output = await runFunction(
    i.parts,
    i.script({}, () => exited("")),
  );
  assert.match((output as { reason: string }).reason, /no longer holds the function/);
  await until(() => i.operator.pod(1).seen.includes("end"));
  assert.deepEqual(i.operator.pod(1).seen, ["start", "tree", "tree-end", "answer", "attach", "end"]);
});

test("a connection that breaks before the function started: the pod gets `start` again, in the same run", async (t) => {
  const i = await instance(t, () => ({ cutsFirst: true, fn: async () => "ok" }));
  assert.deepEqual(await runFunction(i.parts, i.script()), { outcome: "returned", value: "ok" });
  assert.deepEqual(i.operator.pod(1).seen.slice(0, 2), ["start", "start"]);
  assert.deepEqual(
    i.places().map((p) => p.run),
    [1, 1],
  );
});

test("a pod that never starts the function, also one that reads no more of the tree, is lost after a bound", async (t) => {
  const i = await instance(t, (n) => ({ stalls: n === 1 ? "start" : "tree", fn: async () => "ok" }));
  const large = async (): Promise<Uint8Array> => Buffer.alloc(32 << 20);
  const parts = { ...i.parts, tree: large, times: { ...i.parts.times, startWithin: 100 } };
  const output = await runFunction(parts, i.script({ pin: true }));
  assert.match((output as { reason: string }).reason, /each of 3 runs was lost.*did not start in the pod in 100 ms/);
  assert.equal(i.objects().length, 3);
  // The exit of the state does not wait for such a pod.
  const stuck = runFunction({ ...parts, times: i.parts.times }, i.query({ id: "effect-2" }));
  await until(() => i.operator.pods.size === 4 && i.operator.pod(4).seen.length > 0);
  i.exit.abort(new Error("the state exited"));
  await assert.rejects(stuck, /the state exited/);
});

test("one timeout covers each run together, and the wait for a pod does not count (ADR-0090)", async (t) => {
  const i = await instance(t, (n) => (n === 1 ? "wait" : { fn: () => new Promise(() => {}) }));
  const running = runFunction(i.parts, i.query({ timeoutMs: 150 }));
  await until(() => i.objects().length === 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(!i.events().includes("ended"), "it waits for its pod, and the clock stands still");
  const [name] = i.objects();
  await i.operator.make(name!, i.kube.object("functions", name!).spec, { fn: () => new Promise(() => {}) });
  assert.deepEqual(await running, { outcome: "timeout" });
  assert.deepEqual(i.ended, ["effect-1"]);
  await until(() => i.operator.pod(1).seen.includes("end"));
  assert.ok(i.told.some((r) => r.event === "waits" && /its pod starts/.test(r.reason)));

  // The second run gets what the first one left.
  const two = await instance(t, () => ({ fn: () => new Promise(() => {}) }));
  const lost = runFunction(two.parts, two.query({ timeoutMs: 400 }));
  await until(() => two.places().length === 2);
  await new Promise((resolve) => setTimeout(resolve, 200));
  two.operator.lose(two.operator.names()[0]!);
  assert.deepEqual(await lost, { outcome: "timeout" });
  const { run, spentMs } = two.places().at(-1)!;
  assert.equal(run, 2);
  assert.ok(spentMs >= 150 && spentMs < 400, `${spentMs}`);
});

test("when the state exits, the function and its programs end, and nothing of the function counts after it", async (t) => {
  let program1: AbortSignal | undefined;
  const i = await instance(t, () => ({
    fn: async (f) => {
      void f.ask(program("a"));
      await f.ended;
    },
  }));
  const running = runFunction(
    i.parts,
    i.script({ pin: true }, (r) => {
      program1 = r.signal;
      return new Promise(() => {});
    }),
  );
  await until(() => program1 !== undefined);
  i.exit.abort(new Error("the state exited"));
  await assert.rejects(running, /the state exited/);
  assert.match(String(program1!.reason), /the run of the function ended/);
  assert.deepEqual(i.ended, ["effect-1"]);
  assert.ok(i.operator.pod(1).seen.includes("end"));
  await until(() => i.kube.object("functions", i.objects()[0]!) === undefined);
  assert.ok(!i.events().includes("ended"));
});

test("a restart of the Orchestrator: the function goes on, and the next process takes its result, a requested program and the rest of the clock", async (t) => {
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  const i = await instance(t, () => ({
    fn: async (f) => {
      await f.ask(program("a"));
      const b = f.ask(program("b"));
      await gate;
      return Buffer.from((await b).body).toString();
    },
  }));
  const detach = new AbortController();
  const answers = (r: FunctionRequest): Promise<FunctionAnswer> =>
    r.request === 1 ? Promise.resolve(exited("a")) : new Promise(() => {});
  const first = runFunction(i.parts, i.script({ detach: detach.signal }, answers));
  await until(() => i.asked.length === 2);
  const stops = new Error("the Orchestrator stops");
  detach.abort(stops);
  await assert.rejects(first, /the Orchestrator stops/);
  assert.deepEqual(i.ended, []);
  assert.equal(i.asked[1]!.signal.reason, stops, "the handler can tell it from the end of the run");
  assert.ok(!i.operator.pod(1).seen.includes("end"));
  const place = JSON.parse(JSON.stringify(i.places().at(-1))) as FunctionPlace;

  const pods = i.port();
  t.after(() => pods.stop());
  const second = runFunction(
    { ...i.parts, pods },
    i.script({ resume: place }, () => exited("b")),
  );
  await until(() => i.asked.length === 3);
  assert.deepEqual([i.asked[2]!.request, i.asked[2]!.again], [2, true]);
  go();
  assert.deepEqual(await second, { outcome: "returned", value: "b" });
  assert.equal(i.objects().length, 1);
  assert.deepEqual(i.operator.pod(1).seen.filter((f) => f === "start").length, 1);
});

test("the wait for a bound before a later run does not count against the timeout, also when the Orchestrator starts again in it (ADR-0090)", async (t) => {
  const i = await instance(t, (n) => ({ fn: n === 1 ? () => new Promise(() => {}) : async () => "ok" }));
  i.limits.maxQueryPods = 1;
  const timeoutMs = 1_000;
  const detach = new AbortController();
  const first = runFunction(i.parts, i.query({ timeoutMs, detach: detach.signal }));
  await until(() => i.places().some((p) => p.startedAt !== undefined));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The config permits no more query pods, and then the pod of run 1 is lost.
  i.limits.maxQueryPods = 0;
  i.operator.lose(i.operator.names()[0]!);
  await until(() => i.told.some((r) => r.event === "waits" && /maxQueryPods/.test(r.reason)));
  const place = JSON.parse(JSON.stringify(i.places().at(-1))) as FunctionPlace;
  assert.deepEqual([place.run, place.lost, place.startedAt], [1, true, undefined]);
  assert.ok(place.spentMs >= 50 && place.spentMs < timeoutMs, `${place.spentMs}`);
  await new Promise((resolve) => setTimeout(resolve, timeoutMs + 200));
  detach.abort(new Error("the Orchestrator stops"));
  await assert.rejects(first, /the Orchestrator stops/);
  assert.deepEqual(i.ended, ["effect-1"]);

  i.limits.maxQueryPods = 1;
  const pods = i.port();
  t.after(() => pods.stop());
  const parts = { ...i.parts, pods, bounds: queryBounds(() => i.limits) };
  const output = await runFunction(parts, i.query({ timeoutMs, resume: place }));
  assert.deepEqual(output, { outcome: "returned", value: "ok" });
  const last = i.places().at(-1)!;
  assert.deepEqual([last.run, last.spentMs], [2, place.spentMs]);
  assert.deepEqual(i.ended, ["effect-1", "effect-1.2"], "the programs of run 1 ended one time");
});

test("an Orchestrator that stops when it hears of a loss leaves the loss to the next one, which ends the programs before the next run", async (t) => {
  // Pod 1 gives a wrong value, so its run is lost.
  const i = await instance(t, (n) => ({ fn: async () => "ok", ...(n === 1 ? { value: "0".repeat(64) } : {}) }));
  const detach = new AbortController();
  const report = (r: FunctionReport): void => {
    i.told.push(r);
    // The process stops between the loss and the end of the programs.
    if (r.event === "refusal") detach.abort(new Error("the Orchestrator stops"));
  };
  await assert.rejects(runFunction(i.parts, i.query({ detach: detach.signal, report })), /the Orchestrator stops/);
  assert.deepEqual([i.ended, i.events().includes("refusal"), i.events().includes("lost")], [[], true, false]);
  const place = JSON.parse(JSON.stringify(i.places().at(-1))) as FunctionPlace;
  assert.equal(place.lost, undefined);
  assert.deepEqual(await runFunction(i.parts, i.query({ resume: place })), { outcome: "returned", value: "ok" });
  assert.deepEqual(i.ended, ["effect-1", "effect-1.2"]);
});

test("the loss of the last run, and of a Script that is not idempotent, has no place: no restart runs the function again", async (t) => {
  const i = await instance(t, () => ({ fn: () => new Promise(() => {}) }));
  const running = runFunction(i.parts, i.script());
  await until(() => i.places().some((p) => p.startedAt !== undefined));
  i.operator.lose(i.operator.names()[0]!);
  assert.equal((await running).outcome, "unknown");
  assert.ok(i.places().every((p) => p.lost === undefined));
});

test("a result that waits in the pod counts also when the timeout passed while no Orchestrator was there", async (t) => {
  const i = await instance(t, () => ({ fn: async () => "kept" }));
  const detach = new AbortController();
  // The Orchestrator stops between the result and its row.
  const report = (r: FunctionReport): void => {
    if ("place" in r) i.told.push(r);
    if (r.event === "ended") {
      detach.abort(new Error("stopped"));
      throw new Error("the disk is gone");
    }
  };
  await assert.rejects(runFunction(i.parts, i.query({ report, detach: detach.signal })), /stopped/);
  const place = { ...i.places().at(-1)!, startedAt: Date.now() - 60_000 };
  const output = await runFunction(i.parts, i.query({ resume: place, timeoutMs: 1000 }));
  assert.deepEqual(output, { outcome: "returned", value: "kept" });
});

test("a pod that passes a bound ends the function: 9 calls at one time, a flood of frames, a request of the other kind", async (t) => {
  const i = await instance(t, (n) => ({
    fn: async (f) => {
      if (n === 1) for (let k = 0; k < 9; k++) void f.ask(effect("a"));
      if (n === 2) for (let k = 0; k < 2000; k++) f.feed("x");
      if (n === 3) void f.ask(program("a"));
      await f.ended;
    },
  }));
  const never = (): Promise<FunctionAnswer> => new Promise(() => {});
  const reasons: string[] = [];
  for (const id of ["a", "b", "c"]) {
    const got = await runFunction(i.parts, i.query({ id }, never));
    reasons.push((got as { reason: string }).reason);
  }
  assert.match(reasons[0]!, /more than 8 requests are in flight/);
  assert.match(reasons[1]!, /more than 100 lines of the feed/);
  assert.match(reasons[2]!, /a query pod asked for a program/);
  assert.deepEqual(
    i.told.flatMap((r) => (r.event === "refusal" ? [r.reason] : [])),
    ["frame", "frame", "request"],
  );
});

test("20 file calls at one time are taken in turn, and end nothing", async (t) => {
  const i = await instance(t, () => ({
    fn: async (f) => {
      const all = Array.from({ length: 20 }, (_, n) => f.ask({ call: "write", path: `f${n}` }, "x".repeat(4 << 20)));
      return (await Promise.all(all)).length;
    },
  }));
  let now = 0;
  let most = 0;
  const answer = async (): Promise<FunctionAnswer> => {
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, 5));
    now--;
    return { answer: { call: "write" } };
  };
  assert.deepEqual(await runFunction(i.parts, i.script({}, answer)), { outcome: "returned", value: 20 });
  assert.ok(most <= 6, `${most} bodies of 4 MiB were in the Orchestrator at one time`);
});

test("a script pod that does not wait gets one program of 16 MiB at one time, and two reads of 16 MiB: the outputs of one Script have 32 MiB together (ADR-0090)", async (t) => {
  const maxOutput = 16 << 20;
  const i = await instance(t, () => ({
    fn: async (f) => {
      const all = [1, 2, 3, 4];
      await Promise.all(all.map((n) => f.ask({ ...program(`p${n}`), maxOutput })));
      await Promise.all(all.map((n) => f.ask({ call: "read", path: `f${n}`, maxOutput })));
      return "done";
    },
  }));
  let now = 0;
  const most = { program: 0, read: 0 };
  const answer = async ({ ask }: FunctionRequest): Promise<FunctionAnswer> => {
    const kind = ask.call === "program" ? "program" : "read";
    most[kind] = Math.max(most[kind], ++now);
    await new Promise((resolve) => setTimeout(resolve, 20));
    now--;
    return kind === "program" ? exited("") : { answer: { call: "read", size: 0 } };
  };
  assert.deepEqual(await runFunction(i.parts, i.script({}, answer)), { outcome: "returned", value: "done" });
  assert.deepEqual(most, { program: 1, read: 2 });
});

test("a pod that sends much JSON inside each bound is read later, and its function does not end: a long argv, and the input of a call (ADR-0090)", async (t) => {
  // Each one has 170000 values in about 680 KB, and the reader takes 2 MiB in one second after the first 2 MiB.
  const values = Array.from({ length: 170_000 }, () => "a");
  const seven = async (ask: () => Promise<unknown>): Promise<string> => {
    for (let n = 0; n < 7; n++) await ask();
    return "done";
  };
  const took = async (run: Promise<unknown>): Promise<number> => {
    const from = performance.now();
    assert.deepEqual(await run, { outcome: "returned", value: "done" });
    return performance.now() - from;
  };
  const s = await instance(t, () => ({ fn: (f) => seven(() => f.ask({ ...program(), argv: values })) }));
  const q = await instance(t, () => ({ fn: (f) => seven(() => f.ask(effect("a"), JSON.stringify(values))) }));
  const [argv, input] = await Promise.all([
    took(
      runFunction(
        s.parts,
        s.script({}, () => exited("")),
      ),
    ),
    took(runFunction(q.parts, q.query())),
  ]);
  // 7 of them are 4.76 MB, so the last one is read at the earliest after (4.76 - 0.68 - 2.1) / 2.1 seconds.
  assert.ok(argv >= 900, `${argv} ms for the programs`);
  assert.ok(input >= 900, `${input} ms for the calls`);
  assert.deepEqual([s.asked.length, q.asked.length], [7, 7]);
  assert.ok(!s.events().includes("refusal"));
});

test("a call that the handler refuses, and one above maxCalls, throw in the function and do not end it", async (t) => {
  const i = await instance(t, () => ({
    fn: async (f) => [(await f.ask(effect("nope"))).head, (await f.ask(effect("b"))).head],
  }));
  const output = await runFunction(
    i.parts,
    i.query({ maxCalls: 1 }, () => ({ refused: "no such name" })),
  );
  const [first, second] = (output as { value: { reason: string }[] }).value;
  assert.equal(first!.reason, "no such name");
  assert.match(second!.reason, /more than 1 calls/);
  const refusals = i.told.flatMap((r) => (r.event === "refusal" ? [[r.reason, r.message]] : []));
  assert.deepEqual(refusals, [
    ["request", "no such name"],
    ["request", second!.reason],
  ]);
  assert.equal(i.asked.length, 1);
});

test("a pod that sends an answered request again after each attach gets no more than maxCalls calls of the handler", async (t) => {
  const again = encodeFrame({ frame: "request", request: 1, ask: effect("a") });
  const i = await instance(t, () => ({
    fn: async (f) => {
      await f.ask(effect("a"));
      const pod = i.operator.pod(1);
      for (let n = 0; n < 5; n++) {
        const { length } = pod.seen;
        f.cut();
        await until(() => pod.held.get(f.id)?.conn !== undefined);
        f.raw(again);
        await until(() => pod.seen.slice(length).some((name) => name === "answer" || name === "refused"));
      }
      return "done";
    },
  }));
  const answer = (): FunctionAnswer => ({ answer: { call: "effect" }, body: Buffer.from("1") });
  assert.deepEqual(await runFunction(i.parts, i.query({ maxCalls: 3 }, answer)), {
    outcome: "returned",
    value: "done",
  });
  assert.equal(i.asked.length, 3);
});

test("an answer that is larger than the bound of its body counts whole: no other call is made until the pod read it", async (t) => {
  const i = await instance(t, () => ({
    fn: async (f) => {
      const conn = i.operator.pod(1).held.get(f.id)!.conn!;
      conn.pause();
      const first = f.ask(effect("a"));
      await until(() => i.asked.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const second = f.ask(effect("a"));
      await new Promise((resolve) => setTimeout(resolve, 200));
      const before = i.asked.length;
      conn.resume();
      return [before, (await first).body.length, (await second).body.length];
    },
  }));
  // Text with many control characters is up to six times as long in JSON.
  const answer = (): FunctionAnswer => ({ answer: { call: "effect" }, body: Buffer.alloc(40 << 20, "1") });
  const o = i.query({}, answer);
  const handler = { ...o.handler, bodyBound: () => 8 << 20 };
  const output = await runFunction(i.parts, { ...o, handler } as FunctionRunOptions);
  assert.deepEqual(output, { outcome: "returned", value: [1, 40 << 20, 40 << 20] });
});

test("a new connection gives a pod no new rate, and no second tree", async (t) => {
  const i = await instance(t, (n) => ({
    wantsTreeAgain: n === 2,
    fn: async (f) => {
      const feeds = () => i.events().filter((e) => e === "feed").length;
      for (let round = 1; round <= 3; round++) {
        for (let k = 0; n === 1 && k < 600; k++) f.feed("x");
        await until(() => n === 2 || feeds() === round * 600);
        f.cut();
        await until(() => i.operator.pod(n).held.get(f.id)?.conn !== undefined);
      }
    },
  }));
  const flood = await runFunction(i.parts, i.query());
  assert.match((flood as { reason: string }).reason, /more than 100 lines of the feed/);
  const tree = await runFunction(i.parts, i.query({ id: "effect-2" }));
  assert.match((tree as { reason: string }).reason, /asked for the tree of a function that started/);
  assert.equal(i.operator.pod(2).seen.filter((name) => name === "tree").length, 1);
});

test("an object of a later run that an ended Orchestrator wrote and did not report is deleted before the next run", async (t) => {
  const i = await instance(t, () => ({ fn: async () => "ok" }));
  const wait = { signal: new AbortController().signal, waits: () => {} };
  for (const o of [i.query(), i.script({ id: "effect-2", pin: true, idempotent: true })]) {
    const ask = { run: o.run, effect: o.id };
    const left =
      o.kind === "query"
        ? await i.parts.pods.queryPod({ ...ask, assembly: ASSEMBLY, deadlineSeconds: 60 }, wait)
        : (await i.parts.pods.scriptPod({ ...ask, workspace: o.workspace, pin: true }, wait)).name;
    // The row names the object of run 1, and that one is gone.
    const resume = { object: functionName(o.kind), run: 1, spentMs: 0, startedAt: Date.now() };
    const pods = i.port();
    t.after(() => pods.stop());
    assert.deepEqual(await runFunction({ ...i.parts, pods }, { ...o, resume }), { outcome: "returned", value: "ok" });
    assert.equal(i.places().at(-1)!.run, 2);
    assert.notEqual(i.places().at(-1)!.object, left);
    assert.equal(i.kube.object("functions", left), undefined);
  }
});

test("a result that the pod sends two times counts one time, and the second is late", async (t) => {
  const result = encodeFrame({ frame: "result", outcome: "returned" }, Buffer.from('"one"'));
  const i = await instance(t, () => ({
    fn: (f) => {
      f.raw(Buffer.concat([result, encodeFrame({ frame: "result", outcome: "returned" }, Buffer.from('"two"'))]));
      return new Promise(() => {});
    },
  }));
  assert.deepEqual(await runFunction(i.parts, i.query()), { outcome: "returned", value: "one" });
  await until(() => i.told.some((r) => r.event === "refusal" && r.reason === "late"));
});

test("a workflow file that does not load in the pod, and an input above 1 MiB, are defects: the runner rejects", async (t) => {
  const i = await instance(t, () => ({ unfound: "cannot find module" }));
  await assert.rejects(runFunction(i.parts, i.query()), /found no function at its address: cannot find module/);
  await until(() => i.kube.object("functions", i.objects()[0]!) === undefined);
  await assert.rejects(runFunction(i.parts, i.query({ input: "x".repeat(2 << 20) })), /its bound is 1048576/);
  assert.equal(i.objects().length, 1);
});

test("a pod that finds no function after it said that the function started is a lost run and no defect (ADR-0090)", async (t) => {
  const i = await instance(t, (n) => ({
    fn: async (f) => {
      if (n === 3) return "found";
      f.raw(encodeFrame({ frame: "result", outcome: "no-function", message: "cannot find module" }));
      return new Promise(() => {});
    },
  }));
  const script = await runFunction(i.parts, i.script({ pin: true }));
  assert.ok(script.outcome === "unknown" && /found no function .*cannot find module/.test(script.reason as string));
  assert.deepEqual(i.ended, ["effect-1"]);
  // A Query runs again whole after each loss.
  assert.deepEqual(await runFunction(i.parts, i.query({ id: "effect-2" })), { outcome: "returned", value: "found" });
  assert.deepEqual(i.ended, ["effect-1", "effect-2", "effect-2.2"]);
});

test("the bounds of the Instance on query pods: a Query above one waits with the reason, and starts when a pod went", async (t) => {
  const i = await instance(t, () => ({ fn: async (f) => (await f.ask(effect("a"))).head.frame }));
  i.limits.maxQueryPods = 1;
  let go!: (a: FunctionAnswer) => void;
  const held = new Promise<FunctionAnswer>((resolve) => (go = resolve));
  const first = runFunction(
    i.parts,
    i.query({}, () => held),
  );
  await until(() => i.asked.length === 1);
  const second = runFunction(
    i.parts,
    i.query({ id: "effect-2" }, () => ({ refused: "x" })),
  );
  await until(() => i.told.some((r) => r.event === "waits" && /functions\.maxQueryPods/.test(r.reason)));
  assert.equal(i.objects().length, 1);
  go({ refused: "x" });
  assert.equal((await first).outcome, "returned");
  assert.equal((await second).outcome, "returned");
  assert.equal(i.objects().length, 2);
});

test("a ready pod whose take the operator does not accept gets no byte and is no lost run: the Script runs in a new pod (ADR-0001)", async (t) => {
  const i = await instance(t, () => ({ fn: async () => "ok" }));
  i.parts.pods.keepReady([{ assembly: ASSEMBLY, size: 1 }]);
  await until(() => i.parts.pods.counts()[0]?.count === 1);
  const [ready] = i.operator.names();
  i.operator.refuse(ready!, "the node n1 lost a Proof");
  assert.deepEqual(await runFunction(i.parts, i.script()), { outcome: "returned", value: "ok" });
  assert.deepEqual(i.operator.pods.get(ready!)!.received, [], "no connection");
  assert.ok(!i.events().includes("lost"));
  assert.deepEqual(
    i.places().map((p) => p.run),
    [1, 1, 1],
    "two pods and one start are of run 1",
  );
  // The Script waited for a new pod, so its take of the ready one is not told (ADR-0087).
  const taken = i.told.flatMap((r) => (r.event === "taken" ? [r.from] : []));
  assert.deepEqual(taken, ["new"]);
  await until(() => i.kube.object("functions", ready!) === undefined);
});

test("a defect that the handler gives ends the function and rejects, also for an idempotent Script: no next run mends it (ADR-0067)", async (t) => {
  const i = await instance(t, () => ({ fn: async (f) => void (await f.ask(program("a"))) }));
  const defect = new FunctionDefect("the Harness refused the call");
  const o = i.script({ idempotent: true }, () => Promise.reject(defect));
  await assert.rejects(runFunction(i.parts, o), defect);
  assert.deepEqual(i.ended, ["effect-1"]);
  assert.equal(i.asked.length, 1);
  assert.ok(!i.events().includes("ended"));
});

test("the answers in one pod have 32 MiB together across its Scripts: one above it waits and a long wait is told, until a Script has its answer or ends", async (t) => {
  /** One for each answer that a function has and whose `taken` the pod did not send yet. */
  const taken: (() => void)[] = [];
  const i = await instance(t, () => ({
    takes: () => new Promise<void>((resolve) => void taken.push(resolve)),
    fn: async (f) => {
      const { size } = JSON.parse(f.input) as { size: number };
      const { body } = await f.ask({ call: "read", path: "big", maxOutput: size });
      if (f.id.startsWith("stays")) await f.ended;
      return body.length;
    },
  }));
  const parts = { ...i.parts, times: { ...i.parts.times, tellWait: 50 } };
  const answer = ({ ask }: FunctionRequest): FunctionAnswer => {
    const size = ask.call === "read" ? ask.maxOutput : 0;
    return { answer: { call: "read", size }, body: Buffer.alloc(size) };
  };
  const run = (id: string, mib: number, more: Partial<ScriptRunOptions> = {}) =>
    runFunction(parts, i.script({ id, input: { size: mib << 20 }, ...more }, answer));
  const stays = ["stays-1", "stays-2"].map((id) => run(id, 16).catch((err: Error) => err.message));
  await until(() => taken.length === 2);

  const told: FunctionReport[] = [];
  const third = run("third", 1, { report: (r) => void told.push(r) });
  await until(() => told.some((r) => r.event === "waits" && /32 MiB together/.test(r.reason)));
  const answers = (): number => i.operator.pod(1).seen.filter((name) => name === "answer").length;
  assert.deepEqual([i.operator.pods.size, answers()], [1, 2], "one pod serves the three, and the third answer waits");
  taken[0]!();
  assert.deepEqual(await third, { outcome: "returned", value: 1 << 20 });
  const events = told.map((r) => r.event);
  assert.ok(events.indexOf("waited") > events.lastIndexOf("waits"), String(events));

  // The pod never says `taken` for the third one, which ended, or for the two that end now.
  i.exit.abort(new Error("the state exited"));
  assert.deepEqual(await Promise.all(stays), ["the state exited", "the state exited"]);
  const { signal } = new AbortController();
  const last = await Promise.all(["last-1", "last-2"].map((id) => run(id, 16, { signal })));
  assert.deepEqual(
    last.map((o) => o.outcome),
    ["returned", "returned"],
  );
});

test("a pod that never says `taken` gets at most 512 answers, also when they have no bytes: the next one waits", async (t) => {
  const i = await instance(t, () => ({
    takes: () => new Promise<void>(() => {}),
    fn: async (f) => {
      for (let n = 0; n < 600; n++) await f.ask({ call: "exists", path: "a" });
      return "each one came";
    },
  }));
  const parts = { ...i.parts, times: { ...i.parts.times, tellWait: 50 } };
  const run = runFunction(
    parts,
    i.script({}, () => ({ answer: { call: "exists", exists: true } })),
  );
  const stopped = run.catch((err: Error) => err.message);
  await until(() => i.told.some((r) => r.event === "waits" && /32 MiB together/.test(r.reason)));
  assert.equal(i.operator.pod(1).seen.filter((name) => name === "answer").length, 512);
  i.exit.abort(new Error("the state exited"));
  assert.equal(await stopped, "the state exited");
});

test("the wait of an answer names what holds the pod: the Scripts of the Workspace, or the function that is alone in it", async (t) => {
  for (const [kind, words] of [
    ["script", /script pod: the answers to the Scripts of this Workspace/],
    ["pinned", /in the pod of the Script: the function did not take/],
    ["query", /in the pod of the Query: the function did not take/],
  ] as const) {
    const i = await instance(t, () => ({
      takes: () => new Promise<void>(() => {}),
      fn: (f) =>
        Promise.all(
          [1, 2, 3].map(() => f.ask(kind === "query" ? effect("runs") : { call: "read", path: "a", maxOutput: 1 })),
        ),
    }));
    const parts = { ...i.parts, times: { ...i.parts.times, tellWait: 20 } };
    const body = Buffer.alloc(16 << 20);
    const answer = (): FunctionAnswer =>
      kind === "query" ? { answer: { call: "effect" }, body } : { answer: { call: "read", size: body.length }, body };
    const options = kind === "query" ? i.query({}, answer) : i.script({ pin: kind === "pinned" }, answer);
    const stopped = runFunction(parts, options).catch((err: Error) => err.message);
    await until(() => i.told.some((r) => r.event === "waits" && /32 MiB together/.test(r.reason)));
    const reason = i.told.flatMap((r) => (r.event === "waits" && /32 MiB/.test(r.reason) ? [r.reason] : [])).at(-1)!;
    assert.match(reason, words);
    i.exit.abort(new Error("the state exited"));
    assert.equal(await stopped, "the state exited");
  }
});

test("a fifth Script of the Workspace waits for a place in the script pod, and this wait is not in its timeout; a pinned one has a pod of its own", async (t) => {
  const i = await instance(t, () => ({
    fn: async (f) => (f.id.startsWith("stays") ? f.ended : f.id),
  }));
  const four = [1, 2, 3, 4].map((n) =>
    runFunction(i.parts, i.script({ id: `stays-${n}` })).catch((err: Error) => err.message),
  );
  await until(() => i.events().filter((e) => e === "started").length === 4);
  const told: FunctionReport[] = [];
  const { signal } = new AbortController();
  const fifth = runFunction(
    i.parts,
    i.script({ id: "fifth", signal, timeoutMs: 300, report: (r) => void told.push(r) }),
  );
  await until(() => told.length > 0);
  assert.deepEqual(told, [
    { event: "waits", reason: "4 Scripts of the Workspace run in its script pod, and the bound is 4" },
  ]);
  const pinned = await runFunction(i.parts, i.script({ id: "pinned", pin: true, signal }));
  assert.deepEqual(pinned, { outcome: "returned", value: "pinned" });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(told.length, 1);
  i.exit.abort(new Error("the state exited"));
  await Promise.all(four);
  assert.deepEqual(await fifth, { outcome: "returned", value: "fifth" });
});

for (const [what, half] of [
  ["no connection to it opens", false],
  ["the open connection gives no word", true],
] as const) {
  test(`a Script whose timeout passes while ${what} holds its place until the pod took its end`, async (t) => {
    const i = await instance(t, () => ({ fn: async (f) => f.ended }));
    let net = true;
    const connect = (ip: string, port: number) => {
      if (net) return i.operator.connect(ip, port);
      return tcpConnect(1, "127.0.0.1");
    };
    const parts = { ...i.parts, connect };
    for (let n = 0; n < 3; n++) parts.scripts.hold("uid-ws-1");
    const run = runFunction(parts, i.script({ timeoutMs: 300 }));
    await until(() => i.events().includes("started"));
    net = false;
    if (half) i.operator.pod(1).deafen();
    else i.operator.pod(1).cut();
    assert.deepEqual(await run, { outcome: "timeout" });
    let placed = false;
    const next = parts.scripts.take("uid-ws-1", { signal: i.exit.signal, waits: () => {} });
    void next.then(() => (placed = true));
    // Longer than `dialFor`, and than the time that the end of a connection waits.
    await new Promise((resolve) => setTimeout(resolve, half ? 2500 : 600));
    assert.equal(placed, false, "the function can live in the pod");
    assert.equal(i.operator.pod(1).held.size, 1);
    net = true;
    await next;
    assert.equal(i.operator.pod(1).held.size, 0);
  });
}

test("a request that waits before its work is told with the words of its handler, and the end of the request ends the wait", async (t) => {
  const i = await instance(t, () => ({ fn: async (f) => void (await f.ask(program("a"))) }));
  const parts = { ...i.parts, times: { ...i.parts.times, tellWait: 20 } };
  let go = (): void => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  const run = runFunction(
    parts,
    i.script({
      handler: {
        ask: async ({ waits }) => {
          waits("the Harness has no room");
          await held;
          return exited("");
        },
        end: async () => {},
      },
    }),
  );
  await until(() => i.told.some((r) => r.event === "waits" && r.reason === "the Harness has no room"));
  go();
  await run;
  assert.equal(
    i
      .events()
      .filter((e) => e === "waits" || e === "waited")
      .at(-1),
    "waited",
  );
});
