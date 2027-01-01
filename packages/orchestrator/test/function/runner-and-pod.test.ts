// The two real sides of the wire of a function (ADR-0058, ADR-0090): the runner of the Orchestrator (effects/function-run.ts)
// and the program of the pod, as a process of its own. Between them are the real mutual TLS, the real port of the Function
// objects on the suite's fake API server, and the real archive of an Assembly. The operator of the tests makes one process
// for each Function object, with the env that the operator writes from it. The handler answers from fixed values: the two
// Effects have their own.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { functionTrees } from "../../src/assembly/function-tree.ts";
import { kubeClient } from "../../src/cluster/kube-client.ts";
import { kubeFunctions } from "../../src/cluster/function-kube.ts";
import { functionValue } from "../../src/cluster/function-object.ts";
import {
  endFunction,
  runFunction,
  type FunctionAnswer,
  type FunctionPlace,
  type FunctionReport,
  type FunctionRequest,
  type QueryRunOptions,
  type ScriptRunOptions,
} from "../../src/effects/function-run.ts";
import { podBytes } from "../../src/effects/pod-bytes.ts";
import { scriptBounds } from "../../src/effects/script-bounds.ts";
import { queryBounds } from "../../src/effects/query-bounds.ts";
import { fakeKube } from "../_fake-kube.ts";
import { ASSEMBLY, queryAt, scriptAt, writeAssembly } from "./_orchestrator.ts";
import { podProcesses, type Wrong } from "./_pod-processes.ts";

const until = async (what: () => boolean): Promise<void> => {
  for (let n = 0; !what(); n++) {
    if (n > 3000) throw new Error(`it did not come: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

function instance(t: TestContext, wrong?: Wrong) {
  const dir = mkdtempSync(join(tmpdir(), "jr2-joined-"));
  const root = join(dir, ".jr2", "assemblies", ASSEMBLY);
  mkdirSync(root, { recursive: true });
  writeAssembly(root);

  const kube = fakeKube();
  const { pods, connect } = podProcesses(t, kube, wrong);

  const client = kubeClient({ baseUrl: "http://kube", token: async () => kube.token, fetch: kube.fetch });
  const functions = kubeFunctions({
    namespace: "ns",
    client,
    signingKey: Buffer.alloc(32, 7),
    backoffMs: 5,
    log: () => {},
  });
  const stopping = new AbortController();
  t.after(() => {
    stopping.abort(new Error("the test ended"));
    functions.stop();
  });
  /** The connections of the runner, in order. */
  const sockets: Socket[] = [];
  const parts = {
    pods: functions,
    bounds: queryBounds(() => ({ maxQueryPods: 16, queryPodStartsPerSecond: 1000 })),
    podBytes: podBytes(),
    scripts: scriptBounds(),
    stopping: stopping.signal,
    tree: functionTrees(dir),
    connect: (ip: string): Socket => {
      const socket = connect(ip);
      sockets.push(socket);
      return socket;
    },
    times: { dialAgain: 5, dialAgainMost: 20 },
  };

  const told: FunctionReport[] = [];
  const asked: FunctionRequest[] = [];
  const ended: string[] = [];
  const exit = new AbortController();
  type Answer = (r: FunctionRequest) => FunctionAnswer | Promise<FunctionAnswer>;
  const shared = (answer: Answer) => ({
    run: "run-1",
    assembly: ASSEMBLY,
    output: z.any() as z.ZodType,
    timeoutMs: 60_000,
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
  /** The counts of the answers and of the Scripts in each pod start at 0, as in an Orchestrator that started again. */
  const restart = (): void => void Object.assign(parts, { podBytes: podBytes(), scripts: scriptBounds() });
  const endOf = (object: string, id: string): Promise<void> =>
    endFunction(parts, object, id, AbortSignal.timeout(10_000));
  type Of<O> = Pick<O, "id" & keyof O> & Partial<O>;
  const query = (actor: string, o: Of<QueryRunOptions>, answer: Answer) =>
    runFunction(parts, {
      kind: "query",
      address: queryAt(actor),
      maxCalls: 1000,
      input: undefined,
      ...shared(answer),
      ...o,
    });
  const script = (actor: string, o: Of<ScriptRunOptions>, answer: Answer) =>
    runFunction(parts, {
      kind: "script",
      address: scriptAt(actor),
      idempotent: false,
      pin: false,
      cwd: "/work/app/main",
      workspace: { name: "ws-1", uid: "uid-ws-1", selection: { assembly: ASSEMBLY }, levels: { kernel: ["own"] } },
      input: undefined,
      ...shared(answer),
      ...o,
    });
  return { kube, pods, sockets, told, asked, ended, exit, restart, endOf, query, script };
}

const exited = (stdout: string): FunctionAnswer => ({
  answer: { call: "program", outcome: "exited", code: 0, stdout: stdout.length, stderr: 0, cut: false },
  body: Buffer.from(stdout),
});
const events = (told: readonly FunctionReport[]): string[] => told.map((r) => r.event).filter((e) => e !== "waits");

test("a Script whose programs have long lists of arguments is read later and returns, and its line has no character that turns the text", async (t) => {
  const i = instance(t);
  const from = performance.now();
  const output = await i.script("longLists", { id: "e1", input: { count: 7 } }, () => exited(""));
  assert.deepEqual(output, { outcome: "returned", value: "done" });
  // 7 heads of 600 KB: the last one is read at the earliest after (4.2 - 0.6 - 2.1) / 2.1 seconds.
  assert.ok(performance.now() - from >= 700);
  assert.equal(i.asked.length, 7);
  const lines = i.told.flatMap((r) => (r.event === "feed" ? [r.text] : []));
  assert.equal(lines.at(-1), "ok fdp.exe");
  assert.ok(!events(i.told).includes("refusal"));
});

test("a Script: the runner sends its start and the tree, the function runs a program and returns a value; the next one of the Workspace runs in the same pod, with no second tree", async (t) => {
  const i = instance(t);
  const sha = "f".repeat(40);
  const first = await i.script("verify", { id: "e1", input: { ref: "main" } }, () => exited(`${sha}\n`));
  assert.deepEqual(first, { outcome: "returned", value: { sha, cwd: "/work/app/main", name: "MAIN" } });
  const [request] = i.asked;
  const { timeoutMs, ...ask } = request!.ask as Extract<FunctionRequest["ask"], { call: "program" }>;
  assert.deepEqual(ask, { call: "program", argv: ["git", "rev-parse", "main"], maxOutput: 1 << 20 });
  assert.ok(timeoutMs > 3_590_000 && timeoutMs <= 3_600_000, `what is left of the Script: ${timeoutMs}`);
  assert.deepEqual([request!.function, request!.request, request!.again], ["e1", 1, false]);
  assert.deepEqual(events(i.told), ["pod", "taken", "started", "feed", "ended"], "the top of the file writes one line");
  assert.deepEqual(i.ended, ["e1"]);

  const [one, two] = [
    i.script("count", { id: "e2" }, () => exited("")),
    i.script("logs", { id: "e3" }, () => exited("")),
  ];
  const value = ((await one) as { value: { runs: number; env: Record<string, string> } }).value;
  assert.equal(value.runs, 1, "a process of its own");
  assert.ok(!Object.keys(value.env).some((name) => name.startsWith("JR2_")));
  assert.deepEqual(await two, { outcome: "returned", value: "done" });
  assert.equal(i.pods.length, 1, "the Scripts with no `pin` of a Workspace share one pod");
  const lines = i.told.flatMap((r) => (r.event === "feed" ? [r.text] : []));
  for (const line of ["one", "an error { a: 1 }"]) assert.ok(lines.includes(line), `${line}: ${JSON.stringify(lines)}`);
});

test("a Query: each call goes to the handler and its answer to the function; a call that is refused throws there; the pod and its object go at the end", async (t) => {
  const i = instance(t);
  const pages = [[{ id: 1 }, { id: 2 }], [{ id: 3 }], []];
  const response = (page: number): FunctionAnswer => ({
    answer: { call: "effect" },
    body: Buffer.from(
      JSON.stringify({
        outcome: "response",
        status: 200,
        headers: {},
        body: JSON.stringify(pages[page - 1]),
        truncated: false,
      }),
    ),
  });
  const got = await i.query("pages", { id: "q1" }, (r) => {
    assert.equal(r.ask.call === "effect" && r.ask.name, "runs");
    return response((JSON.parse(Buffer.from(r.body).toString()) as { page: number }).page);
  });
  assert.deepEqual(got, { outcome: "returned", value: { found: [{ id: 1 }, { id: 2 }, { id: 3 }], status: 200 } });
  assert.deepEqual(
    i.asked.map((r) => r.request),
    [1, 2, 3],
  );
  const { name } = i.kube.writes.find((w) => w.method === "POST")!.body.metadata as { name: string };
  await until(() => i.kube.object("functions", name) === undefined);

  const refused = await i.query("one", { id: "q2", input: { name: "runs" } }, () => ({ refused: "no such page" }));
  assert.equal(refused.outcome, "returned");
  const { threw } = (refused as { value: { threw: { call: string; outcome: string; reason: string } } }).value;
  assert.deepEqual([threw.call, threw.outcome, threw.reason], ["runs", "refused", "no such page"]);
  assert.equal(i.pods.length, 2, "each Query has a pod of its own");
});

test("a function that throws, one whose value the schema refuses, and one that the address does not find", async (t) => {
  const i = instance(t);
  const none = (): FunctionAnswer => ({ refused: "no" });
  assert.deepEqual(await i.script("throws", { id: "e1", input: { what: "error" } }, none), {
    outcome: "threw",
    message: "the version is wrong",
  });
  const invalid = await i.script("logs", { id: "e2", output: z.strictObject({ a: z.string() }) }, none);
  assert.equal(invalid.outcome, "invalid");
  await assert.rejects(i.script("nobody", { id: "e3" }, none), /nobody/);
});

test("a connection that breaks while a program runs: the runner attaches to the same function, and the program is asked for one time", async (t) => {
  const i = instance(t);
  let done!: (a: FunctionAnswer) => void;
  const answer = new Promise<FunctionAnswer>((resolve) => (done = resolve));
  const running = i.script("verify", { id: "e1", input: { ref: "main" } }, () => answer);
  await until(() => i.asked.length === 1);
  i.sockets.at(-1)!.destroy();
  await until(() => i.sockets.length === 2);
  // The answer waits for the new connection.
  done(exited("abc\n"));
  assert.deepEqual(await running, { outcome: "returned", value: { sha: "abc", cwd: "/work/app/main", name: "MAIN" } });
  assert.equal(i.asked.length, 1);
  assert.equal(i.pods.length, 1);
  assert.equal(events(i.told).filter((e) => e === "started").length, 1);
});

test("two Scripts of one pod with 32 MiB each: while the process of the first reads nothing, the answer of the second waits, and then both have their bytes", async (t) => {
  const i = instance(t);
  const file = join(mkdtempSync(join(tmpdir(), "jr2-blocks-")), "go");
  const [stdout, stderr] = [16 << 20, 16 << 20];
  const both: FunctionAnswer = {
    answer: { call: "program", outcome: "exited", code: 0, stdout, stderr, cut: false },
    body: Buffer.alloc(stdout + stderr, "a"),
  };
  // The first one asks, and then it blocks its process.
  const blocked = i.script("blocks", { id: "e1", input: { until: file } }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return both;
  });
  await until(() => i.asked.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 900));
  let ended = false;
  const second = i.script("heavy", { id: "e2", input: { count: 1, maxOutput: "16Mi" } }, () => both);
  void second.then(() => (ended = true));
  await until(() => i.told.some((r) => r.event === "waits" && /32 MiB together/.test(r.reason)));
  assert.equal(ended, false);
  writeFileSync(file, "");
  assert.deepEqual(await blocked, { outcome: "returned", value: stdout });
  assert.deepEqual(await second, { outcome: "returned", value: "done" });
  assert.equal(i.pods.length, 1);
});

test("the pod runs 4 Scripts at one time: the fifth gets no process until the function of one of them ended", async (t) => {
  const i = instance(t);
  const done: ((a: FunctionAnswer) => void)[] = [];
  const held = () => new Promise<FunctionAnswer>((resolve) => void done.push(resolve));
  const four = [1, 2, 3, 4].map((n) => i.script("verify", { id: `e${n}`, input: { ref: "main" } }, held));
  await until(() => i.asked.length === 4);
  const fifth = i.script("verify", { id: "e5", input: { ref: "main" } }, held);
  const reason = "4 Scripts of the Workspace run in its script pod, and the bound is 4";
  await until(() => i.told.some((r) => r.event === "waits" && r.reason === reason));
  const pid = i.pods[0]!.process.pid!;
  const functions = () => readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([i.asked.length, functions(), i.pods.length], [4, 4, 1]);
  done[0]!(exited("abc\n"));
  assert.equal((await Promise.race(four)).outcome, "returned");
  await until(() => i.asked.length === 5);
  assert.equal(functions(), 4);
  for (const answer of done.slice(1)) answer(exited("abc\n"));
  for (const run of [...four, fifth]) assert.equal((await run).outcome, "returned");
});

test("the Orchestrator starts again and the Script that waited comes before the four that run: it gets no process until one of them ended", async (t) => {
  const i = instance(t);
  const done: ((a: FunctionAnswer) => void)[] = [];
  const held = () => new Promise<FunctionAnswer>((resolve) => void done.push(resolve));
  const input = { ref: "main" };
  const stops = new AbortController();
  const places = new Map<string, FunctionPlace>();
  const ids = ["e1", "e2", "e3", "e4"];
  const before = [...ids, "e5"].map((id) => {
    const report = (r: FunctionReport): void => {
      i.told.push(r);
      if ("place" in r && r.place !== undefined) places.set(id, r.place);
    };
    return i.script("verify", { id, input, detach: stops.signal, report }, held).catch((err: Error) => err.message);
  });
  const reason = "4 Scripts of the Workspace run in its script pod, and the bound is 4";
  const waits = () => i.told.filter((r) => r.event === "waits" && r.reason === reason).length;
  await until(() => i.asked.length === 4 && waits() === 1);
  stops.abort(new Error("the Orchestrator stops"));
  await Promise.all(before);

  i.restart();
  done.length = 0;
  const fifth = i.script("verify", { id: "e5", input }, held);
  const four = ids.map((id) => i.script("verify", { id, input, resume: places.get(id)! }, held));
  await until(() => i.asked.length === 8 && waits() === 2);
  const { pid } = i.pods[0]!.process;
  const functions = () => readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([i.asked.length, functions(), i.pods.length], [8, 4, 1]);
  assert.ok(!i.asked.some((r) => r.function === "e5"));
  done[0]!(exited("abc\n"));
  assert.equal((await Promise.race(four)).outcome, "returned");
  await until(() => i.asked.some((r) => r.function === "e5"));
  assert.equal(functions(), 4);
  for (const answer of done.slice(1)) answer(exited("abc\n"));
  for (const run of [...four, fifth]) assert.equal((await run).outcome, "returned");
});

test("the Orchestrator ends while a Script does not read its 32 MiB, and the next one ends the function: its process goes, and the pod gives the next Script the same bytes", async (t) => {
  const i = instance(t);
  const never = join(mkdtempSync(join(tmpdir(), "jr2-blocks-")), "go");
  const [stdout, stderr] = [16 << 20, 16 << 20];
  const both: FunctionAnswer = {
    answer: { call: "program", outcome: "exited", code: 0, stdout, stderr, cut: false },
    body: Buffer.alloc(stdout + stderr, "a"),
  };
  const processes = (): number[] => {
    const { pid } = i.pods[0]!.process;
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").split(" ").filter(Boolean).map(Number);
  };
  const stops = new AbortController();
  const blocked = i.script("blocks", { id: "e1", input: { until: never }, detach: stops.signal }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return both;
  });
  blocked.catch(() => {});
  await until(() => i.asked.length === 1);
  // The answer left, and the process of the function took nothing of it.
  await new Promise((resolve) => setTimeout(resolve, 900));
  stops.abort(new Error("the Orchestrator stops"));
  await assert.rejects(blocked, /the Orchestrator stops/);
  const [old] = processes();
  assert.ok(old !== undefined, "the function goes on in its pod");

  i.restart();
  const place = i.told.find((r) => r.event === "pod")!.place;
  await i.endOf(place.object, "e1");
  await until(() => !processes().includes(old));
  assert.deepEqual(await i.script("heavy", { id: "e2", input: { count: 1, maxOutput: "16Mi" } }, () => both), {
    outcome: "returned",
    value: "done",
  });
  assert.equal(i.pods.length, 1, "the pod serves the next Scripts of the Workspace");
});

for (const [what, wrong] of [
  ["that knows another key of the Orchestrator gives no value", { orchestratorKey: makeKeyCert().publicKey }],
  ["with another value than that of its object", { value: functionValue() }],
] as const) {
  test(`a pod ${what}: the runner sends it nothing, and the Query runs in a new pod (ADR-0058)`, async (t) => {
    const i = instance(t, (n) => (n === 1 ? wrong : {}));
    const got = await i.query("pid", { id: "q1" }, () => ({ refused: "no" }));
    assert.deepEqual(got, { outcome: "returned", value: (got as { value: number }).value });
    assert.deepEqual(
      i.told.flatMap((r) => (r.event === "refusal" ? [r.reason] : [])),
      ["value"],
    );
    assert.equal(i.pods.length, 2);
    // The first pod heard no frame: it starts no function, and it has nothing to refuse but the dial.
    assert.doesNotMatch(i.pods[0]!.log(), /event=refuse /);
    if ("orchestratorKey" in wrong) assert.match(i.pods[0]!.log(), /event=refuse-dial/);
  });
}

test("the state exits while the function runs: the runner sends `end`, and the pod kills the function and the program that it started", async (t) => {
  const i = instance(t);
  const running = i.script("hangs", { id: "e1" }, () => new Promise(() => {}));
  running.catch(() => {});
  await until(() => i.asked.length === 1);
  const line = i.told.flatMap((r) => (r.event === "feed" ? [r.text] : [])).find((text) => /^\d+ \d+$/.test(text))!;
  const pids = line.split(" ").map(Number);
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(pids.every(alive));
  i.exit.abort(new Error("the state exited"));
  await assert.rejects(running, /the state exited/);
  await until(() => !pids.some(alive));
  assert.deepEqual(i.ended, ["e1"]);
});
