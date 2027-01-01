// The Scripts and the Queries of a run, as `jr2 status <runId>` and `jr2 gates` show them (ADR-0090). The Orchestrator is the
// real one behind the CLI: its run host, its API, the service of its functions and the port of the Function objects. The
// pods are the small ones of its own tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AnyStateMachine } from "xstate";
import { z } from "zod";
import { defineEvent, gate, http, jr2Setup, query, script } from "@jr2/orchestrator";
import { createApp, type GateInboxEntry } from "@jr2/orchestrator/internal";
import { main } from "../src/cli.ts";
import { functionLines, waitingLines } from "../src/commands/status.ts";
import type { RunStatus } from "../src/client.ts";
import type { Io } from "../src/output.ts";
import { fixtures } from "./_orchestrator.ts";

const {
  FakeEffector,
  fakeWorkspace,
  functionRig,
  handles,
  recorder,
  sandboxMachine,
  sandboxRig,
  waitFor,
  withHandler,
} = fixtures;

const go = defineEvent({ name: "go", input: z.object({}) });
const uses = { page: http({ method: "GET", url: "https://api.test/pages", idempotent: true }) };
const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const output = z.any() as z.ZodType;

/** `jr2` with the API of this host, and what each stream got. */
function cliOf(host: Parameters<typeof createApp>[0]) {
  const app = createApp(host);
  return async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      env: { JR2_URL: "http://test" },
      cwd: "/",
      fetch: (url, init) => Promise.resolve(app.request(url, init)),
    };
    assert.equal(await main(args, io), 0, err.join(""));
    return { result: JSON.parse(out.join("")) as unknown, err: err.join("") };
  };
}

test("a Script that ended and a look that waits: `jr2 status` says how the Script ended, its runs, its programs and why the look waits, and `jr2 gates` says the wait at the Gate", async (t) => {
  const s = recorder();
  const verify = withHandler(script(never, { output }), s.handlerOf);
  const read = withHandler(query(never, { output, uses }), recorder().handlerOf);
  const review = gate({
    delivers: [go],
    look: { read: read as never, input: () => ({}), until: () => ({ type: "go" }) } as never,
  });
  const machine = jr2Setup({
    events: [go],
    actors: { ws: fakeWorkspace(handles({})), verify: verify as never, review },
  }).createMachine({
    id: "w",
    invoke: { src: "ws" },
    initial: "verifying",
    states: {
      verifying: { invoke: { src: "verify", input: {}, onDone: "open" } },
      open: { invoke: { src: "review", id: "review" }, on: { go: "done" } },
      done: { type: "final" },
    },
  } as never) as unknown as AnyStateMachine;
  let returns!: () => void;
  const returned = new Promise<void>((resolve) => (returns = resolve));
  const rig = await functionRig(t, machine, () => ({ fn: () => returned.then(() => 1) }));
  rig.limits.maxQueryPods = 0;
  const { host, start, feed } = rig.boot();
  const jr2 = cliOf(host);
  const runId = await start();
  await waitFor(() => feed.some((e) => e.kind === "effect" && e.stage === "started"));
  assert.match((await jr2("status", runId)).err, /^script: verify running, 1 run$/m, "a Script with no program");

  const list = [
    { n: 1, program: "git", outcome: "exited", code: 0 },
    { n: 2, program: "npm", outcome: "exited", code: 1 },
    { n: 3, program: "sleep", outcome: "timeout" },
  ];
  s.seats[0]!.programs({ run: 1, started: 3, list });
  returns();
  await waitFor(() => host.status(runId)!.waiting.length === 1);
  const { err, result } = await jr2("status", runId);
  assert.match(err, /^script: verify returned, 1 run: git exit 0, npm exit 1, sleep timeout$/m);
  assert.match(err, /^query: look in review running, 0 runs$/m);
  assert.match(err, /^waiting: look in review: .*functions\.maxQueryPods.* \(since \d{4}-.*Z\)$/m);
  assert.deepEqual((result as RunStatus).functions, host.status(runId)!.functions);

  const inbox = (await jr2("gates")).result as GateInboxEntry[];
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0]!.gate, "review");
  assert.equal(inbox[0]!.look!.waits!.message, host.status(runId)!.waiting[0]!.message);
  assert.deepEqual([inbox[0]!.look!.last, inbox[0]!.look!.failed], [undefined, 0], "a read that waits has not failed");
  await host.stop(runId);
});

test("the `http` read of a look that waits for room in the Effector: one `waiting:` line, and the same reason in `jr2 gates`", async (t) => {
  const review = gate({
    delivers: [go],
    look: { read: uses.page, input: () => undefined, every: "1h", until: () => ({ type: "go" }) },
  });
  const machine = jr2Setup({ events: [go], actors: { review } }).createMachine({
    id: "w",
    initial: "open",
    states: { open: { invoke: { src: "review", id: "review" }, on: { go: "done" } }, done: {} },
  }) as unknown as AnyStateMachine;
  const fake = new FakeEffector();
  fake.full = true;
  const effector = () => ({ placement: "instance" as const, service: "s", transport: fake.transport });
  const rig = await functionRig(t, machine, () => "wait", undefined, { effector });
  const { host, start } = rig.boot();
  const jr2 = cliOf(host);
  const runId = await start();
  await waitFor(() => host.status(runId)!.waiting.length > 0);
  const { err } = await jr2("status", runId);
  assert.deepEqual(err.match(/^waiting: .*$/gm)!.length, 1);
  assert.match(err, /^waiting: look in review: .*at their bound \(since \d{4}-.*Z\)$/m);
  assert.doesNotMatch(err, /^(query|script|functions): /m);
  const [entry] = (await jr2("gates")).result as GateInboxEntry[];
  assert.equal(entry!.look!.waits!.message, host.status(runId)!.waiting[0]!.message);
  assert.equal(entry!.look!.failed, 0);
  await host.stop(runId);
});

test("a look whose Query fails: `jr2 gates` says when, why and how many reads in a row failed, and `jr2 status` shows the read as a Query", async (t) => {
  t.mock.method(console, "error", () => {});
  const review = gate({
    delivers: [go],
    look: { read: query(never, { output, uses }), input: () => undefined, every: "1h", until: () => ({ type: "go" }) },
  });
  // The event comes from the Gate only when the read passed: this Machine does not take it.
  const machine = jr2Setup({ events: [go], actors: { review } }).createMachine({
    id: "w",
    initial: "open",
    states: {
      open: { invoke: { src: "review", id: "review" }, on: { go: { target: "done", guard: () => false } } },
      done: {},
    },
  }) as unknown as AnyStateMachine;
  const down = () => ({ fn: () => Promise.reject(new Error("the tracker is down")) });
  const effector = () => ({ placement: "instance" as const, service: "s", transport: new FakeEffector().transport });
  const rig = await functionRig(t, machine, down, undefined, { effector });
  const { host, start } = rig.boot();
  const jr2 = cliOf(host);
  const runId = await start();
  await waitFor(() => host.gateInbox(() => true)[0]?.look?.last !== undefined);
  const { look } = ((await jr2("gates")).result as GateInboxEntry[])[0]!;
  assert.ok(Date.parse(look!.last!.at) > 0);
  assert.deepEqual(look, {
    last: { at: look!.last!.at, cause: "start", outcome: "failed", reason: "the tracker is down" },
    failed: 1,
  });
  assert.match((await jr2("status", runId)).err, /^query: look in review threw, 1 run$/m);
  await host.stop(runId);
});

test("the programs that a Script starts in the Sandbox are on its line: how each one ended, one that runs, and one that jr2 ended with its Script", async (t) => {
  const rig = await sandboxRig(t, sandboxMachine("recovers"));
  const { host, start } = rig.boot();
  const jr2 = cliOf(host);
  const runId = await start("scripts");
  await waitFor(() => host.status(runId)?.value === "done", 30_000);
  const lineOf = async (id: string) => (await jr2("status", id)).err.split("\n").find((l) => l.startsWith("script: "));
  const node = process.execPath;
  assert.equal(
    await lineOf(runId),
    `script: recovers in 0.outer.running returned, 1 run: ${node} exit 3, no-such-program not started`,
  );

  const lives = await sandboxRig(t, sandboxMachine("lives"));
  const next = lives.boot();
  const other = cliOf(next.host);
  const live = await next.start("scripts");
  await waitFor(() => next.host.status(live)?.functions?.[0]?.programs?.length === 1, 30_000);
  const where = "script: lives in 0.outer.running";
  assert.ok((await other("status", live)).err.includes(`${where} running, 1 run: ${node} running\n`));
  await next.host.cancel(live);
  assert.ok((await other("status", live)).err.includes(`${where} aborted, 1 run: ${node} ended with the Script\n`));
});

test("a Script whose pod has no node says so, as the scheduler gives it; the wait goes when the pod is there (ADR-0064, ADR-0090)", async (t) => {
  const verify = withHandler(script(never, { output }), recorder().handlerOf);
  const machine = jr2Setup({
    events: [],
    actors: { ws: fakeWorkspace(handles({})), verify: verify as never },
  }).createMachine({
    id: "w",
    invoke: { src: "ws" },
    initial: "verifying",
    states: { verifying: { invoke: { src: "verify", input: {} } } },
  } as never) as unknown as AnyStateMachine;
  const rig = await functionRig(t, machine, () => "wait");
  const { host, start } = rig.boot();
  const jr2 = cliOf(host);
  const runId = await start();
  await waitFor(() => rig.written().length === 1);
  const name = rig.written()[0]!;
  const message = "0/3 nodes are available: 3 Insufficient cpu.";
  const pod = { name, uid: "u", scheduled: { status: "False", reason: "Unschedulable", message } };
  rig.kube.setStatus("functions", name, { phase: "Pending", pod });
  await waitFor(() => host.status(runId)!.waiting[0]?.message.includes("nodes") === true);
  const { err } = await jr2("status", runId);
  assert.match(
    err,
    /^waiting: verify: its pod waits for a node: 0\/3 nodes are available: 3 Insufficient cpu\. \(since .*Z\)$/m,
  );
  assert.match(err, /^script: verify running, 1 run$/m);
  await host.cancel(runId);
  assert.doesNotMatch((await jr2("status", runId)).err, /^waiting:/m);
});

const run: RunStatus = {
  runId: "r1",
  workflow: "w",
  instanceId: "i",
  status: "active",
  value: "x",
  context: {},
};

test("the lines of the Scripts and the Queries: each one that runs, the last 20 that ended, the older ones counted, and no name that a Sandbox gave can change the terminal", () => {
  assert.deepEqual([functionLines(run), waitingLines(run)], [[], []]);
  const at = "2026-10-20T00:00:01Z";
  const looks = Array.from({ length: 22 }, () => ({
    kind: "query" as const,
    slot: "look",
    child: "",
    effect: "e",
    outcome: "returned" as const,
    runs: 1,
    at,
  }));
  const lines = functionLines({ ...run, functions: looks });
  assert.equal(lines.length, 21);
  assert.equal(lines[0], "functions: 2 older Scripts and Queries; the result lists them all");
  assert.equal(lines.at(-1), "query: look returned, 1 run");
  assert.equal(
    functionLines({ ...run, functions: looks, functionsDropped: 7 })[0],
    "functions: 9 older Scripts and Queries; the result lists the newest ones",
  );

  const programs = Array.from({ length: 20 }, (_, n) => ({ n, program: "ls", outcome: "exited" as const, code: 0 }));
  const verify = {
    kind: "script" as const,
    slot: "verify",
    child: "F-1",
    effect: "e",
    outcome: "threw" as const,
    runs: 3,
    at,
  };
  // One that still runs is never one of the older ones, also when many ended after its start.
  const hangs = { ...verify, outcome: "running" as const, runs: 1 };
  const withHang = functionLines({ ...run, functions: [hangs, ...looks] });
  assert.deepEqual(withHang.slice(0, 2), [lines[0], "script: verify in F-1 running, 1 run"]);
  assert.equal(withHang.length, 22);
  assert.match(
    functionLines({ ...run, functions: [{ ...verify, programs, programsDropped: 4 }] })[0]!,
    /^script: verify in F-1 threw, 3 runs: 4 older programs, ls exit 0(, ls exit 0){19}$/,
  );
  const ends = [
    { n: 1, program: "a\u001b[2J\nb", outcome: "not-started" as const },
    { n: 2, program: "make", outcome: "killed" as const, signal: "SIGKILL" },
    { n: 3, program: "node", outcome: "unknown" as const },
    { n: 4, program: "sleep" },
  ];
  assert.deepEqual(functionLines({ ...run, functions: [{ ...verify, programs: ends }] }), [
    "script: verify in F-1 threw, 3 runs: a\ufffd[2J\ufffdb not started, make killed by SIGKILL, node unknown, sleep ended with the Script",
  ]);
  assert.match(functionLines({ ...run, functions: [{ ...hangs, programs: ends }] })[0]!, /, sleep running$/);
});

test("a Workspace that waits for capacity has a `waiting:` line too, by its place in the run (ADR-0064)", () => {
  const since = "2026-10-20T00:00:01Z";
  assert.deepEqual(
    waitingLines({
      ...run,
      waiting: [
        { child: "F-1", on: "node", message: "0/3 nodes are available", since },
        { child: "", on: "quota", message: "exceeded quota", since },
      ],
    }),
    [
      `waiting: Workspace F-1: 0/3 nodes are available (since ${since})`,
      `waiting: Workspace: exceeded quota (since ${since})`,
    ],
  );
});

test("an Effect that waits before it runs has a `waiting:` line, by its slot and its Machine (ADR-0068)", () => {
  const since = "2026-10-20T00:00:01Z";
  const message = "the answers that the Effector holds and reads are at their bound of 512 MiB together";
  assert.deepEqual(
    waitingLines({
      ...run,
      waiting: [
        { child: "F-1", on: "effect", slot: "publish", message, since },
        { child: "", on: "effect", slot: "issue", message, since },
      ],
    }),
    [`waiting: publish in F-1: ${message} (since ${since})`, `waiting: issue: ${message} (since ${since})`],
  );
});
