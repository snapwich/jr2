// The handler of a Script (ADR-0090), rule by rule, with a port of the test at each of its two places: what the pod asks for,
// one start of a program at most, the answers that stay, the end, and what the row of the ledger gets. The real other sides
// are in test/function/script-in-sandbox.test.ts and script-in-command-pod.test.ts.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { MAX_EXEC_HEAD_BYTES, type ExecCall } from "@jr2/agent-protocol/wire";
import { harnessApp } from "@jr2/harness/app";
import { ExecCalls } from "@jr2/harness/exec-calls";
import { testChildren } from "@jr2/harness/test-children";
import { ExecBusy, ExecNotSent, ExecRefused, type ExecPort } from "../../src/turns/exec-port.ts";
import { createExecPort } from "../../src/turns/harness-client.ts";
import { headAndBytes } from "@jr2/agent-protocol/head-and-bytes";
import type { EffectRow, ScriptPrograms } from "../../src/effects/effect.ts";
import { dropSavedTails } from "../../src/effects/effect.ts";
import {
  EffectorForged,
  EffectorNotSent,
  EffectorRefused,
  MAX_SCRIPT_HEAD_BYTES,
  type EffectorTarget,
  type ScriptCall,
  type ScriptCallState,
  type ScriptOpen,
  type ScriptState,
} from "../../src/effects/effector-wire.ts";
import { FunctionDefect, type FunctionHandler, type FunctionRequest } from "../../src/effects/function-run.ts";
import type { FunctionSeat } from "../../src/effects/function-start.ts";
import { SCRIPT_TIMING, scriptHandler, type ScriptPorts } from "../../src/effects/script-handler.ts";
import type { ScriptParts } from "../../src/effects/script-effect.ts";
import { EffectorBusy, type ScriptsPort } from "../../src/effects/scripts-client.ts";
import type { RunTapEvent } from "../../src/turns/tap.ts";
import { FakeCommandPods } from "../_commands.ts";
import { answerOf, handles, noCalls } from "../_effects.ts";
import { waitFor } from "../_fixtures.ts";

Object.assign(SCRIPT_TIMING, { endWithinMs: 60, againMs: 1, againMostMs: 5 });

const SHA = "3".repeat(40);
const WORKTREE = "/work/app/run";
const running = new AbortController();
const none = new Uint8Array(0);
const program = (...argv: string[]) => ({ call: "program", argv, timeoutMs: 9_999_999, maxOutput: 1024 }) as const;

/** The seat of a Script, and what the handler put on its row. */
function seatOf(
  o: { pin?: boolean; kept?: Record<string, unknown>; pods?: FakeCommandPods; cut?: boolean; worktree?: string } = {},
) {
  const kept: Array<Record<string, unknown>> = [];
  const marks: Array<{ text?: string; program?: number }> = [];
  const told: Array<Extract<RunTapEvent, { type: "program-ended" }>> = [];
  let parts = 0;
  let programs: ScriptPrograms | undefined;
  const cut: EffectRow = {
    state: "settled",
    kind: "command",
    slot: "cut",
    sandbox: "ws-1",
    repo: "app",
    cut: { path: WORKTREE, branch: "b" },
    output: {},
    at: "2026-01-01T00:00:00.000Z",
  };
  const seat = {
    id: "e",
    slot: "lint",
    self: {},
    parts: { kind: "script", pin: o.pin ?? false, idempotent: false, timeoutMs: 60_000, inputKeys: [], secrets: [] },
    definition: {},
    binding: {
      runId: "r",
      effectRows: () => (o.cut === false ? {} : { c: cut }),
      effectRow: () => undefined,
      placementRoute: () => ["root"],
      tap: (event: RunTapEvent) => void (event.type === "program-ended" && told.push(event)),
      effector: (): EffectorTarget => ({ placement: "sandbox", service: "here" }),
      ...(o.pods ? { commandPods: o.pods } : {}),
    },
    input: { sha: SHA },
    ambient: { ...handles({ app: "/work/app" }), bindings: { app: "https://git.example.com/app.git" } },
    worktree: o.worktree ?? WORKTREE,
    mark: (m: { text?: string }) => void marks.push(m),
    kept: o.kept,
    keep: (data: Record<string, unknown>, p?: ScriptPrograms) => {
      kept.push(data);
      programs = p ?? programs;
    },
    programs: (p: ScriptPrograms) => void (programs = p),
    part: () => ++parts,
  } as unknown as FunctionSeat<ScriptParts>;
  return { seat, kept, marks, told, programs: () => programs };
}

const made = (ports: ScriptPorts, seat: FunctionSeat<ScriptParts>): FunctionHandler => {
  const handler = scriptHandler(ports)(seat);
  assert.ok(!("invalid" in handler));
  return handler;
};
const request = (n: number, ask: unknown, body: Uint8Array = none, more: Partial<FunctionRequest> = {}) =>
  ({
    function: "e",
    run: 1,
    request: n,
    ask,
    body,
    again: false,
    signal: running.signal,
    waits: () => {},
    ...more,
  }) as FunctionRequest;

/** A Harness that ends each program at once, with its number as the stdout. */
function harness(change: Partial<ExecPort> = {}) {
  const starts: Array<{ id: string; n: number; call: ExecCall; bytes: string }> = [];
  const forgot: number[] = [];
  const ends: string[] = [];
  const port = {
    ...noCalls,
    startCall: async (id: string, n: number, call: ExecCall, bytes: Uint8Array) =>
      void starts.push({ id, n, call, bytes: Buffer.from(bytes).toString() }),
    streamCall: async (id: string, n: number) =>
      starts.some((s) => s.id === id && s.n === n) ? { stream: "", next: 0, ended: true } : undefined,
    readCall: async (_id: string, n: number) => answerOf({ outcome: "exited", code: 0, stdout: String(n) }),
    forgetCall: async (_id: string, n: number) => void forgot.push(n),
    endCalls: async (id: string) => void ends.push(id),
    ...change,
  } as ExecPort;
  return { starts, forgot, ends, ports: { exec: () => port } satisfies ScriptPorts };
}

// --- The request ------------------------------------------------------------------------------------------------

test("the Orchestrator says the Worktree and the bound of the time; the pod says an argv, an env, a stdin and a path", async () => {
  const h = harness();
  const s = seatOf();
  const handler = made(h.ports, s.seat);
  const got = await handler.ask(
    request(1, { ...program("cat", "a b"), env: { CI: "1" }, stdin: true }, Buffer.from("in")),
  );
  assert.ok("answer" in got);
  assert.equal(Buffer.from(got.body!).toString(), "1");
  assert.deepEqual(h.starts, [
    {
      id: "e",
      n: 1,
      call: { ...program("cat", "a b"), env: { CI: "1" }, stdin: true, timeoutMs: 60_000, worktree: WORKTREE },
      bytes: "in",
    },
  ]);
  assert.deepEqual(s.marks[0], { stage: "output", text: "$ cat a b\n", program: 1 });
});

test("a request that is none of a Script is refused, and nothing starts: a secret, an id of the pod's, a call of a Query", async () => {
  const h = harness();
  const s = seatOf();
  const handler = made(h.ports, s.seat);
  const refused: Array<[unknown, RegExp, Uint8Array?, number?]> = [
    [{ ...program("a"), env: { TOKEN: { secret: "deploy" } } }, /holds a secret/],
    [{ ...program("a"), worktree: "/work/other" }, /not one of a Script/],
    [{ ...program("a"), sandbox: "ws-2" }, /not one of a Script/],
    [{ call: "effect", name: "runs" }, /a Script makes no call/],
    [{ call: "exists", path: "a" }, /takes no bytes/, Buffer.from("x")],
    [program("a"), /takes no bytes/, Buffer.from("x")],
    [program("a"), /at most 10000 calls/, none, 10_001],
  ];
  for (const [ask, why, body, n] of refused) {
    const got = await handler.ask(request(n ?? 1, ask, body ?? none));
    assert.ok("refused" in got, String(why));
    assert.match(got.refused, why);
  }
  assert.deepEqual([h.starts, s.kept, s.marks], [[], [], []]);
});

test("a call whose head is too long with what jr2 adds is refused, and the function hears it: the real Harness takes the longest one", async () => {
  const app = harnessApp({
    runSubmissionFor: () => async () => {},
    calls: new ExecCalls({ children: testChildren(), workRoot: process.cwd() }),
    longPollMs: 1_000,
  });
  const fetch = (async (url: string, init?: RequestInit) => app.request(url, init)) as typeof globalThis.fetch;
  const exec = () => createExecPort({ baseUrl: "http://harness.invalid", fetch });
  const head = { ...program("a", ""), timeoutMs: 60_000, worktree: WORKTREE };
  const room = MAX_EXEC_HEAD_BYTES - JSON.stringify(head).length;
  const s = seatOf();
  const handler = made({ exec }, s.seat);
  const over = await handler.ask(request(1, program("a", "x".repeat(room + 1))));
  assert.ok("refused" in over);
  assert.match(
    over.refused,
    /has 1048577 bytes, and its bound is 1048576: give a long text to a program on its `stdin`/,
  );
  assert.deepEqual([s.kept, s.marks], [[], []]);
  // No such Worktree is here, so the program does not start: the Harness read the call and answered it.
  const most = await handler.ask(request(1, program("a", "x".repeat(room))));
  assert.ok("answer" in most && most.answer.call === "program" && most.answer.outcome === "not-started");

  const e = effector();
  const pinned = made(e.ports, seatOf({ pin: true, pods: new FakeCommandPods() }).seat);
  const clone = { ...program("a", ""), timeoutMs: 60_000, cwd: "." };
  const left = MAX_SCRIPT_HEAD_BYTES - JSON.stringify(clone).length;
  assert.ok("refused" in (await pinned.ask(request(1, program("a", "x".repeat(left + 1))))));
  assert.deepEqual(e.log, []);
  assert.ok("answer" in (await pinned.ask(request(1, program("a", "x".repeat(left))))));
});

// --- One start at most --------------------------------------------------------------------------------------------

test("the row has the number of a program before its start leaves; a start that never left, or that found 8 programs, goes out again", async () => {
  let tries = 0;
  const s = seatOf();
  const h = harness();
  const start = h.ports.exec().startCall;
  const ports: ScriptPorts = {
    exec: () => ({
      ...h.ports.exec(),
      startCall: async (...args) => {
        const { open, ...kept } = s.kept.at(-1)!;
        assert.deepEqual([kept, Object.keys(open as object)], [{ function: "e", sent: 4 }, ["4"]]);
        tries++;
        if (tries === 1) throw new ExecNotSent("refused");
        if (tries === 2) throw new ExecBusy("8 programs run");
        await start(...args);
      },
    }),
  };
  assert.ok("answer" in (await made(ports, s.seat).ask(request(4, program("a")))));
  assert.equal(tries, 3);
});

test("a start that can have arrived is never sent again: not after an error, and not after a restart of the Orchestrator", async () => {
  let tries = 0;
  const marks: number[] = [];
  const lost = harness({
    startCall: async () => {
      tries++;
      throw new Error("socket hang up");
    },
    forgetCall: async (_id, n) => void marks.push(n),
  });
  const first = await made(lost.ports, seatOf().seat).ask(request(2, program("npm", "test")));
  assert.ok("unknown" in first);
  assert.match(first.unknown, /^the program npm test: its start can have reached the Harness/);
  assert.equal(tries, 1);
  assert.deepEqual(marks, [2], "a start that is still on its way finds the mark of a delete");

  const again = harness();
  const s = seatOf({ kept: { function: "e", sent: 2 } });
  const handler = made(again.ports, s.seat);
  const known = await handler.ask(request(2, program("npm", "test"), none, { again: true }));
  assert.ok("unknown" in known);
  assert.deepEqual(again.starts, []);
  // A number that is not on the row never left, also when the pod asks for it again.
  assert.ok("answer" in (await handler.ask(request(3, program("npm", "test"), none, { again: true }))));
  assert.equal(again.starts.length, 1);
  // The numbers of another run of the function are its own.
  const run2 = request(1, program("a"), none, { function: "e.2", run: 2 });
  assert.ok("answer" in (await handler.ask(run2)));
  assert.deepEqual(s.kept.at(-1), { function: "e.2", sent: 1, open: {} });
});

test("a refusal of the Harness is a defect of jr2, and not a word about how a program ended", async () => {
  const h = harness({
    startCall: async () => {
      throw new ExecRefused("the head is not a call");
    },
  });
  await assert.rejects(made(h.ports, seatOf().seat).ask(request(1, program("a"))), FunctionDefect);
});

test("an answer that is not one of the call is `unknown`: the Harness is the word of the Sandbox", async () => {
  const settled = (answer: object, bytes = "") => ({ head: { state: "settled", answer }, bytes: Buffer.from(bytes) });
  const ran = { call: "program", outcome: "exited", code: 0, stdout: 1, stderr: 0, cut: false };
  const wrong = [
    { head: { state: "gone" }, bytes: none },
    { head: { state: "unknown", reason: "no word" }, bytes: none },
    settled({ call: "exists", exists: true }),
    settled({ call: "failed", error: "ENOENT", reason: "no" }),
    settled(ran, "ab"),
    settled({ ...ran, stdout: 1025 }, "x".repeat(1025)),
  ];
  for (const answer of wrong) {
    const h = harness({ readCall: async () => answer });
    const got = await made(h.ports, seatOf().seat).ask(request(1, program("a")));
    assert.ok("unknown" in got, JSON.stringify(answer.head));
  }
  const long = harness({
    readCall: async () => ({ head: { state: "unknown", reason: "x\n".repeat(9000) }, bytes: none }),
  });
  const got = await made(long.ports, seatOf().seat).ask(request(1, program("a")));
  assert.ok("unknown" in got && got.unknown.length < 1100 && !got.unknown.includes("\n"));
});

test("a Harness that answers more than the call permits is read no further, and the answer is `unknown`", async () => {
  const MiB = 1 << 20;
  /** A body that never ends, and how many bytes of it were read. */
  const endless = (first: Uint8Array) => {
    const read = { bytes: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull: (c) => {
        const part = read.bytes === 0 ? first : new Uint8Array(MiB).fill(0x20);
        read.bytes += part.length;
        if (read.bytes > 40 * MiB) c.close();
        else c.enqueue(part);
      },
    });
    return { read, body };
  };
  const ended = () => Response.json({ stream: "", next: 0, ended: true });
  const answered = async (ask: unknown, answers: { stream?: () => Response; read?: () => Response }) => {
    const fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method !== "GET") return new Response("{}", { status: 201 });
      return new URL(url).pathname.endsWith("/stream") ? (answers.stream ?? ended)() : answers.read!();
    }) as typeof globalThis.fetch;
    const exec = () => createExecPort({ baseUrl: "http://harness.invalid", fetch });
    // The program can hang on a Harness that is asked again and again, so the wait has a bound.
    const signal = AbortSignal.timeout(2_000);
    return made({ exec }, seatOf().seat).ask(request(1, ask, none, { signal }));
  };
  const head = headAndBytes({ state: "settled", answer: { call: "read", size: 1 } });
  for (const ask of [program("a"), { call: "read", path: "a", maxOutput: 1 }, { call: "exists", path: "a" }]) {
    const { read, body } = endless(head);
    const got = await answered(ask, { read: () => new Response(body) });
    assert.ok("unknown" in got, JSON.stringify(ask));
    assert.match(got.unknown, /is not one of this call: it is too long/);
    assert.ok(read.bytes < 4 * MiB, `${read.bytes} bytes were read`);
  }
  const { read, body } = endless(Buffer.from('{"stream":"'));
  const flood = await answered(program("a"), { stream: () => new Response(body) });
  assert.ok("unknown" in flood && /stream of call 1 is not the wire's shape/.test(flood.unknown));
  assert.ok(read.bytes < 4 * MiB, `${read.bytes} bytes were read`);
  for (const stream of [
    { stream: 7, next: 0, ended: true },
    { stream: "", next: "0&x=1", ended: true },
  ]) {
    assert.ok("unknown" in (await answered(program("a"), { stream: () => Response.json(stream) })));
  }
});

// --- The answers that stay, and the end -----------------------------------------------------------------------------

test("the newest 32 answers stay at the Harness for a connection that ended, and an older one is forgotten", async () => {
  const h = harness();
  const handler = made(h.ports, seatOf().seat);
  for (let n = 1; n <= 40; n++) await handler.ask(request(n, program("a")));
  await waitFor(() => h.forgot.length === 8);
  assert.deepEqual(h.forgot, [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("the end goes out until the Harness takes it; when it cannot, it is on the log and there is no next run", async (t) => {
  let fails = 1;
  const h = harness();
  const ports = (always: boolean): ScriptPorts => ({
    exec: () => ({
      ...h.ports.exec(),
      endCalls: async (id) => {
        if (always || fails-- > 0) throw new Error("no route");
        h.ends.push(id);
      },
    }),
  });
  Object.assign(SCRIPT_TIMING, { endWithinMs: 2_000 });
  const ok = made(ports(false), seatOf().seat);
  await ok.end("e");
  assert.deepEqual(h.ends, [], "a run that asked for nothing has nothing to end");
  await ok.ask(request(1, program("a")));
  await ok.end("e");
  assert.deepEqual(h.ends, ["e"]);

  Object.assign(SCRIPT_TIMING, { endWithinMs: 60 });
  const said = mock.method(console, "error", () => {});
  t.after(() => said.mock.restore());
  const bad = made(ports(true), seatOf().seat);
  await bad.ask(request(1, program("a")));
  await assert.rejects(bad.end("e"));
  assert.match(String(said.mock.calls[0]!.arguments[0]), /script-end-failed .*run=r .*effect=e/);
});

// --- The programs of the status ----------------------------------------------------------------------------------------

test("the row has the newest 20 programs with how each ended, and its command line", async () => {
  const h = harness({
    readCall: async (_id, n) =>
      n === 30
        ? answerOf({ outcome: "killed", signal: "SIGKILL" })
        : n === 29
          ? answerOf({ outcome: "timeout" })
          : answerOf({ outcome: "exited", code: n }),
  });
  const s = seatOf();
  const handler = made(h.ports, s.seat);
  for (let n = 1; n <= 30; n++)
    await handler.ask(request(n, program(n === 28 ? `a\u001b[31m${"x".repeat(200)}` : "npm", "--loglevel=1")));
  const { run, started, list } = s.programs()!;
  assert.deepEqual([run, started, list.length, list[0]!.n], [1, 30, 20, 11]);
  assert.deepEqual(list.slice(-2), [
    { n: 29, program: "npm", line: "npm --loglevel=1", outcome: "timeout" },
    { n: 30, program: "npm", line: "npm --loglevel=1", outcome: "killed", signal: "SIGKILL" },
  ]);
  assert.match(list[17]!.program, /^a \[31mx+…$/);
  assert.equal(list[17]!.program.length, 101);
});

test("a command line shows each argument apart, on one line, and a long one is cut", async () => {
  const s = seatOf();
  const handler = made(harness({ readCall: async () => answerOf({ outcome: "exited", code: 0 }) }).ports, s.seat);
  const lines: [string[], string][] = [
    [["git", "commit", "-m", "it's\ndone"], "git commit -m 'it'\\''s done'"],
    [["sh", "-c", "echo $HOME", ""], "sh -c 'echo $HOME' ''"],
    [["git", "show", "HEAD~1:a/b.ts"], "git show HEAD~1:a/b.ts"],
    [["node", "-e", "x".repeat(9000)], `node -e ${"x".repeat(992)}…`],
  ];
  for (const [i, [argv]] of lines.entries()) await handler.ask(request(i + 1, program(argv[0]!, ...argv.slice(1))));
  assert.deepEqual(
    s.programs()!.list.map((p) => p.line),
    lines.map(([, line]) => line),
  );
});

test("each program tells its end one time: also one that the list dropped, one that the pod asks again for, and one that the end of the run stops (ADR-0087)", async () => {
  const held = new Set([21, 22]);
  const h = harness({
    streamCall: async (_id, n, _from, _tail, signal?: AbortSignal) =>
      held.has(n)
        ? new Promise((_resolve, reject) => {
            const stop = AbortSignal.any([running.signal, ...(signal instanceof AbortSignal ? [signal] : [])]);
            stop.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
          })
        : { stream: "", next: 0, ended: true },
  } as Partial<ExecPort>);
  const s = seatOf();
  const handler = made(h.ports, s.seat);
  for (let n = 1; n <= 20; n++) await handler.ask(request(n, program("npm", "--token=1")));
  await handler.ask(request(3, program("npm", "--token=1"), none, { again: true }));
  assert.equal(s.told.length, 20);
  for (const n of [21, 22]) void handler.ask(request(n, program("npm"))).catch(() => {});
  await waitFor(() => s.programs()!.started === 22);
  // The next Orchestrator has the row, and ends the run of the function.
  const next = seatOf({ kept: JSON.parse(JSON.stringify(s.kept.at(-1))) });
  await made(h.ports, next.seat).end("e");
  await handler.end("e");
  for (const told of [s.told.slice(20), next.told]) {
    assert.deepEqual(
      told.map(({ program: n, nth, labels }) => [n, nth, labels.outcome]),
      [
        [21, 21, "aborted"],
        [22, 22, "aborted"],
      ],
    );
  }
  assert.deepEqual(
    next.told.map((e) => e.startedAt),
    s.told.slice(20).map((e) => e.startedAt),
    "the start is that of the first process",
  );
  assert.ok(!JSON.stringify(s.told).includes("token") && !JSON.stringify(s.told).includes("npm"));
});

test("a Script in a loop keeps the programs of its newest 20 passes", () => {
  const rows: Record<string, EffectRow> = {};
  for (let i = 0; i < 25; i++) {
    const at = new Date(1_700_000_000_000 + i).toISOString();
    const programs = { run: 1, started: 1, list: [{ n: 1, program: "a" }] };
    rows[`e${i}`] = { state: "settled", kind: "script", slot: "s", programs, output: { outcome: "returned" }, at };
  }
  dropSavedTails(rows, {});
  const kept = Object.entries(rows).flatMap(([id, row]) =>
    "programs" in row && row.programs!.list.length > 0 ? [id] : [],
  );
  assert.deepEqual(
    kept,
    Array.from({ length: 20 }, (_, i) => `e${i + 5}`),
  );
  assert.deepEqual((rows.e0 as { programs?: unknown }).programs, { run: 1, started: 1, list: [] }, "the count stays");
});

// --- The Command pod of a pinned Script -----------------------------------------------------------------------------------

/** An Effector that is ready at once and ends each call at once. */
function effector(change: Partial<ScriptsPort> = {}) {
  const log: string[] = [];
  const opens: ScriptOpen[] = [];
  const calls: ScriptCall[] = [];
  const ready: ScriptState = { script: "e", state: "ready" };
  const ran: ScriptCallState = {
    state: "settled",
    answer: { call: "program", outcome: "exited", code: 0, stdout: 0, stderr: 0, cut: false },
  };
  const port: ScriptsPort = {
    open: async (id, req) => {
      log.push(`open ${id}`);
      opens.push(req);
      return ready;
    },
    poll: async (id) => (log.push(`poll ${id}`), ready),
    end: async (id) => void log.push(`end ${id}`),
    startCall: async (id, n, call) => {
      log.push(`start ${id} ${n}`);
      calls.push(call);
      return { state: ran, bytes: none };
    },
    readCall: async (id, n) => (log.push(`read ${id} ${n}`), { state: ran, bytes: none }),
    stream: async () => undefined,
    forgetCall: async (id, n) => void log.push(`forget ${id} ${n}`),
    ...change,
  };
  return { log, opens, calls, ran, ports: { scripts: () => port } satisfies ScriptPorts };
}

test("a pinned Script asks for its Command object at its first request, one time, and the open has the commit and the Repo of its Worktree", async () => {
  const pods = new FakeCommandPods();
  const e = effector();
  const s = seatOf({ pin: true, pods });
  const handler = made(e.ports, s.seat);
  assert.equal(pods.created.length, 0);
  await Promise.all([1, 2].map((n) => handler.ask(request(n, program("a")))));
  assert.equal(pods.created.length, 1);
  const { name: _name, value, ...ask } = pods.created[0]!;
  assert.deepEqual(ask, { workspace: "ws-1", route: ["root"], slot: "lint", run: "r", effect: "e" });
  const repo = { gitDir: "app/default/.git", worktree: "app/run" };
  assert.deepEqual(e.opens, [{ repo, url: "https://git.example.com/app.git", pin: SHA, value, timeoutMs: 60_000 }]);
  assert.ok(e.calls.every((c) => c.call === "program" && c.cwd === "."));
  assert.ok(!JSON.stringify(s.kept).includes(value));

  // An Orchestrator that ended while it wrote the object kept no word of the run.
  const left = new FakeCommandPods();
  await left.create({ workspace: "ws-1", route: ["root"], slot: "lint", run: "r", effect: "e" });
  await made(effector().ports, seatOf({ pin: true, pods: left }).seat).end("e");
  assert.deepEqual(left.live(), []);

  await handler.end("e");
  assert.equal(e.log.at(-1), "end e");
  assert.deepEqual(pods.live(), []);
});

test("a full Effector takes the call after the answers that stay are forgotten, and a start whose answer was lost goes out again", async () => {
  const faults = [new EffectorBusy("32 MiB"), new Error("socket hang up"), new EffectorNotSent("stopping")];
  const e = effector();
  const port = e.ports.scripts();
  const ports: ScriptPorts = {
    scripts: () => ({
      ...port,
      startCall: async (id, n, ...rest) => {
        const fault = n === 2 ? faults.shift() : undefined;
        if (fault !== undefined) throw fault;
        return port.startCall(id, n, ...rest);
      },
    }),
  };
  const handler = made(ports, seatOf({ pin: true, pods: new FakeCommandPods() }).seat);
  await handler.ask(request(1, program("a")));
  assert.ok("answer" in (await handler.ask(request(2, program("a")))));
  assert.deepEqual(e.log, ["open e", "start e 1", "forget e 1", "start e 2"]);
});

test("after a restart of the Orchestrator the open is polled: no second Command object, and no second open", async () => {
  const pods = new FakeCommandPods();
  const e = effector();
  const { seat } = seatOf({ pin: true, pods, kept: { function: "e", sent: 1, opened: true } });
  assert.ok("answer" in (await made(e.ports, seat).ask(request(1, program("a"), none, { again: true }))));
  assert.deepEqual([pods.created, e.log], [[], ["poll e", "start e 1"]]);
});

test("the wait for a Command pod above the bound of its Workspace is told in the operator's words, until the pod opens", async () => {
  const pods = new FakeCommandPods();
  const message = "the Workspace ws-1 has 8 Command pods, the most that live at one time";
  const opening: ScriptState = { script: "e", state: "opening" };
  const waits: (string | undefined)[] = [];
  let polls = 0;
  const e = effector({
    open: async () => opening,
    poll: async () => {
      if (polls++ === 0) pods.setStatus({ phase: "Pending", message });
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (!waits.includes(message)) return opening;
      return { script: "e", state: "ready" };
    },
  });
  const ask = request(1, program("a"), none, { waits: (reason) => void waits.push(reason) });
  assert.ok("answer" in (await made(e.ports, seatOf({ pin: true, pods }).seat).ask(ask)));
  assert.ok(waits.includes(message));
  assert.equal(waits.at(-1), undefined);
});

test("a Command pod that does not open is `unknown` with its reason; a refusal of the Effector is a defect", async () => {
  const said = async (change: Partial<ScriptsPort>, pods = new FakeCommandPods()) => {
    const got = await made(effector(change).ports, seatOf({ pin: true, pods }).seat).ask(request(1, program("a")));
    assert.ok("unknown" in got);
    return got.unknown;
  };
  const ended = async (): Promise<ScriptState> => ({ script: "e", state: "ended", reason: "no such commit" });
  assert.match(await said({ open: ended }), /no such commit/);
  assert.match(
    await said({
      open: async () => {
        throw new EffectorForged("another key");
      },
    }),
    /another key/,
  );
  const refused = new FakeCommandPods();
  refused.refuseCreate = new Error("forbidden");
  assert.match(await said({}, refused), /the Command object could not be written: forbidden/);

  const pods = new FakeCommandPods();
  const opening: ScriptState = { script: "e", state: "opening" };
  const refuses = async (): Promise<ScriptState> => {
    pods.setStatus({ phase: "Refused", message: "no such slot" });
    return opening;
  };
  assert.match(
    await said({ open: async () => opening, poll: refuses }, pods),
    /the operator refused the Command object: no such slot/,
  );

  const malformed = effector({
    open: async () => {
      throw new EffectorRefused("the request is malformed");
    },
  });
  const { seat } = seatOf({ pin: true, pods: new FakeCommandPods() });
  await assert.rejects(made(malformed.ports, seat).ask(request(1, program("a"))), FunctionDefect);

  // A client that cannot be made is no word of the pod either: nothing was sent, and no next run mends it.
  const noClient: ScriptPorts = {
    scripts: () => {
      throw new Error("the key of the Effector is no key");
    },
  };
  const other = seatOf({ pin: true, pods: new FakeCommandPods() }).seat;
  await assert.rejects(
    made(noClient, other).ask(request(1, program("a"))),
    (err) => err instanceof FunctionDefect && /is no key/.test(err.message),
  );
});

test("the end of a pinned Script holds when the Effector is gone but its Command object went, because its programs are in that pod", async (t) => {
  const said = mock.method(console, "error", () => {});
  const warned = mock.method(console, "warn", () => {});
  t.after(() => (said.mock.restore(), warned.mock.restore()));
  const gone = {
    end: async () => {
      throw new EffectorNotSent("no route");
    },
  };
  const pods = new FakeCommandPods();
  const one = made(effector(gone).ports, seatOf({ pin: true, pods }).seat);
  await one.ask(request(1, program("a")));
  await one.end("e");
  assert.deepEqual(pods.live(), []);
  const two = made(effector(gone).ports, seatOf({ pin: true, pods }).seat);
  await two.ask(request(1, program("a")));
  pods.release = async () => {
    throw new Error("forbidden");
  };
  await assert.rejects(two.end("e"), /neither the Effector/);
});

test("a pinned Script can name the default Worktree of a Repo Slot, which no cut makes", async () => {
  const pods = new FakeCommandPods();
  const e = effector();
  const on = (worktree: string) => seatOf({ pin: true, pods, cut: false, worktree }).seat;
  await made(e.ports, on("/work/app/default")).ask(request(1, program("a")));
  assert.deepEqual((e.opens as Array<{ repo: unknown }>)[0]!.repo, {
    gitDir: "app/default/.git",
    worktree: "app/default",
  });
  const other = scriptHandler(e.ports)(on("/work/lib/default"));
  assert.ok("invalid" in other && /names Repo Slot "lib", which its Workspace does not carry/.test(other.invalid));
});

test("a pinned Script on a Worktree that no cut made is `invalid`; with no Command objects it is a defect", () => {
  const pods = new FakeCommandPods();
  assert.deepEqual(scriptHandler(effector().ports)(seatOf({ pin: true, pods, cut: false }).seat), {
    invalid: "no cut made /work/app/run in this Sandbox: cut it with worktree()",
  });
  assert.throws(() => scriptHandler(effector().ports)(seatOf({ pin: true }).seat), /writes no Command object/);
});
