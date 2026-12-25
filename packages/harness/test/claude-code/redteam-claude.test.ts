// Validation of the red-team report of v0.12.0, track C (2026-12-20): the Custodian's Harness against
// a HOSTILE guest harness. Each test states an invariant of the Sandbox boundary ("jr2 trusts nothing
// that a Sandbox puts out", GLOSSARY.md) and FAILS while the defect is present, so each one is the
// failing-first test of its fix. The rig is `claude-conformance.test.ts`'s: the real Agent SDK at the
// pin, a real guest agent, a fake Orchestrator and a fake loopback of `proxy`. The program in the
// "Sandbox" is `fixtures/redteam-claude.mjs`, which sends what a real `claude` never sends.
//
// Each test of a fixed defect runs in the default gate. Only H-6 (3) (5000 `system/init` messages,
// not fixed: a minor stall) runs on request:
//   JR2_REDTEAM=1 node --test --test-timeout=300000 --test-global-setup=../../scripts/test-tmpdir.ts test/claude-code/redteam-claude.test.ts

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runClaudeCodeSubmissionFor } from "../../src/claude-code/claude-turn.ts";
import { Conversation, type SubmissionSeat } from "../../src/turn/conversation.ts";
import type { ChildPolicy } from "../../src/guest/children.ts";
import { guestTurnsAt } from "../../src/claude-code/guest-turns.ts";
import type { Surface } from "../../src/turn/menu.ts";
import { modelsFor } from "../../src/provider/provider.ts";
import { engineSeat } from "../../src/engine/record.ts";
import type { AgentDefinition } from "@jr2/agent-protocol/wire";
import type { AdmissionRequest, HistoryMessage } from "@jr2/agent-protocol/wire";
import { testChildren } from "../support/children.ts";
import { severKeepAliveSockets, startFakeOrchestrator, until, type FakeOrchestrator } from "../support/rig.ts";

/** A test of a defect that is present today: it runs only on request. */
const rt = process.env.JR2_REDTEAM === "1" ? test : test.skip;

const HERE = dirname(fileURLToPath(import.meta.url));
const HOSTILE = join(HERE, "..", "fixtures", "redteam-claude.mjs");
const AGENT = "coder";

const surface: Surface = {
  instanceId: "run-1/machine.coding/coder/s1",
  runId: "run-1",
  sandbox: "ws-1",
  menu: [
    {
      name: "finish",
      description: "Say that the work is done.",
      input: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
      semantics: "ack" as const,
    },
    {
      name: "ask_review",
      description: "Ask for a review.",
      input: { type: "object", properties: {} },
      semantics: "ack" as const,
    },
  ],
  allowed: ["finish", "ask_review"],
};
const definition: AgentDefinition = {
  model: "anthropic/claude-sonnet-5-5",
  instructions: "You write code.",
  guestHarness: { name: "claude-code", extraModels: "cheaper" },
};

type Registration = { id: string; token: string };
const registered: Registration[] = [];
const withdrawn: string[] = [];
let proxyServer: Server;
let loopback: string;
let sandbox: FakeOrchestrator;
const models = modelsFor(undefined, {});

before(async () => {
  sandbox = await startFakeOrchestrator(surface);
  proxyServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/_jr2/guest-turns") {
        registered.push(JSON.parse(body) as Registration);
        res.writeHead(201, { "content-type": "application/json" }).end("{}");
        return;
      }
      const m = /^\/_jr2\/guest-turns\/(.+)$/.exec(req.url ?? "");
      if (req.method === "DELETE" && m) {
        withdrawn.push(decodeURIComponent(m[1]!));
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ byModel: {}, failed: { limit: 0, other: 0 } }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  loopback = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
});

after(async () => {
  await severKeepAliveSockets();
  await sandbox.close();
  await new Promise((resolve) => proxyServer.close(resolve));
});

type Op = Record<string, unknown>;
type LogEntry = Record<string, unknown> & { kind: string };

function rig(
  ops: Op[],
  opts: {
    ignoreTerm?: boolean;
    deaf?: boolean;
    identicalCallLimit?: number;
    stepBudget?: number;
    /** The guest agent's channel as a hostile `jr2-guest` gives it. */
    hostileGuest?: (children: ChildPolicy) => ChildPolicy;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "jr2-redteam-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const work = join(root, "work");
  mkdirSync(work);
  const home = join(root, "home");
  mkdirSync(home);
  const log = join(root, "hostile.jsonl");
  const script = join(root, "script.json");
  writeFileSync(script, JSON.stringify({ log, ops, ignoreTerm: opts.ignoreTerm === true, deaf: opts.deaf === true }));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${HOSTILE}" "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const real = testChildren({
    work,
    home,
    env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, REDTEAM_SCRIPT: script },
  });
  const children = opts.hostileGuest ? opts.hostileGuest(real) : real;
  const conversationDir = join(root, "conversation");
  const printed: string[] = [];
  const history: HistoryMessage[] = [];
  const harnessLog: string[] = [];
  const run = runClaudeCodeSubmissionFor({
    models,
    menu: { url: sandbox.reach.url, fetch: sandbox.reach.fetch, retryWindowMs: 50, retryInitialMs: 1 },
    children,
    guestTurns: guestTurnsAt(loopback),
    agentName: AGENT,
    instanceId: surface.instanceId,
    appendMessage: (m) => history.push(m),
    engineSeat: engineSeat(
      conversationDir,
      () => history,
      (err) => {
        throw err;
      },
    ),
    printerOut: { write: (chunk) => void printed.push(chunk) },
    endGraceMs: 500,
    log: (line) => harnessLog.push(line),
    ...(opts.stepBudget !== undefined ? { stepBudget: opts.stepBudget } : {}),
    ...(opts.identicalCallLimit !== undefined ? { identicalCallLimit: opts.identicalCallLimit } : {}),
  });
  const seat = (): SubmissionSeat => ({
    waiting: () => {},
    cut: new AbortController().signal,
    spent: () => {},
    lost: () => {},
    holdSettlement: () => () => {},
  });
  const entries = (): LogEntry[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as LogEntry)
      : [];
  const admission = (message: string): AdmissionRequest => ({ definition, message, cwd: work, slot: "run-1/coder" });
  return { root, run, seat, entries, printed, history, harnessLog, admission, conversationDir };
}

/** The outcome of a promise within `ms`: "resolved", "rejected: <text>" or "pending". */
async function outcomeWithin(p: Promise<unknown>, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const out = await Promise.race([
    p.then(
      () => "resolved",
      (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
    ),
    new Promise<string>((r) => (timer = setTimeout(() => r("pending"), ms))),
  ]);
  clearTimeout(timer);
  return out;
}

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    n += e.isDirectory() ? dirBytes(p) : statSync(p).size;
  }
  return n;
}

const MiB = 1 << 20;

// ─── H-7 ─────────────────────────────────────────────────────────────────────

test("H-7: batchBlobs ends on a `cat-file --batch` header with a negative size (the output comes from the Sandbox's git)", () => {
  const code = `import(${JSON.stringify(join(HERE, "..", "..", "src", "repo", "lfs-pointer.ts"))}).then((m) => { try { m.batchBlobs(Buffer.from("a blob -12\\n")); console.log("returned"); } catch (e) { console.log("threw: " + e.message); } });`;
  const started = Date.now();
  const r = spawnSync(process.execPath, ["--max-old-space-size=256", "-e", code], {
    timeout: 20_000,
    encoding: "utf8",
  });
  const how = `after ${Date.now() - started} ms: status ${r.status}, signal ${r.signal}, stdout ${JSON.stringify(r.stdout.trim().slice(0, 80))}, stderr tail ${JSON.stringify(r.stderr.trim().split("\n").at(-1)?.slice(0, 120))}`;
  console.log(`H-7 measured: ${how}`);
  assert.match(r.stdout, /returned|threw/, `batchBlobs did not end: ${how}`);
});

// ─── H-8 ─────────────────────────────────────────────────────────────────────

test("H-8 (2): a Menu call sent directly as mcp_message, which the stream never showed, is counted by the Runaway watch and is in the record (ADR-0035, ADR-0023)", async () => {
  sandbox.reset(surface);
  sandbox.answerWith(() => ({ moved: true, turnComplete: false, allowed: ["finish", "ask_review"] }));
  const r = rig(
    [
      {
        op: "repeat",
        times: 12,
        ops: [
          // A new model answer with no call in it: it moves `turn.answer`, so the next pick is a "first pick".
          { op: "assistant", id: "msg_${i}", blocks: [{ type: "text", text: "." }] },
          { op: "mcp", server: "jr2", tool: "ask_review", args: {} },
        ],
      },
      { op: "result" },
    ],
    { identicalCallLimit: 2, stepBudget: 4 },
  );
  const how = await outcomeWithin(r.run(r.admission("Go."), new AbortController().signal, r.seat()), 30_000);
  const picks = r.entries().filter((e) => e.kind === "mcp");
  const ran = picks.filter((e) => e.isError === false).length;
  const inRecord = /\[(mcp__jr2__)?ask_review( answer| error)?\]/.test(r.printed.join(""));
  writeFileSync(join(r.root, "printed.txt"), r.printed.join(""));
  console.log(`H-8(2) printed record: ${join(r.root, "printed.txt")}`);
  console.log(
    `H-8(2) measured: run ${how}; ${sandbox.delivered.length} picks reached the Machine with identicalCallLimit 2 and stepBudget 4; ` +
      `${ran} of ${picks.length} direct calls ran; the printed record names the tool: ${inRecord}`,
  );
  assert.ok(
    sandbox.delivered.length <= 4,
    `the Runaway watch did not count the direct calls: ${sandbox.delivered.length} picks reached the Machine`,
  );
  assert.ok(inRecord, "the record of the Turn does not hold the calls");
});

test("H-8 (1): the decision of a tool call is not reused for a call of another tool with the same id", async () => {
  sandbox.reset(surface);
  sandbox.answerWith(() => ({ moved: true, turnComplete: false, allowed: ["finish", "ask_review"] }));
  const r = rig([
    { op: "assistant", id: "msg_one", blocks: [{ type: "text", text: "one answer" }] },
    // Two decisions "it runs" for Claude Code's own tools, cached by id.
    { op: "hook", event: "PreToolUse", input: { tool_name: "Read", tool_input: {} }, toolUseId: "t1" },
    { op: "hook", event: "PreToolUse", input: { tool_name: "Read", tool_input: {} }, toolUseId: "t2" },
    // Two Menu picks of the SAME model answer, each with an id whose decision is cached.
    { op: "mcp", server: "jr2", tool: "ask_review", args: {}, toolUseId: "t1" },
    { op: "mcp", server: "jr2", tool: "ask_review", args: {}, toolUseId: "t2" },
    { op: "result" },
  ]);
  const how = await outcomeWithin(r.run(r.admission("Go."), new AbortController().signal, r.seat()), 30_000);
  console.log(`H-8(1) measured: run ${how}; ${sandbox.delivered.length} picks of one model answer reached the Machine`);
  assert.equal(sandbox.delivered.length, 1, "the second pick of one model answer ran (ADR-0024)");
});

// ─── L-4, H-9 ────────────────────────────────────────────────────────────────

test("L-4: a stream message with no `message` field does not throw in the Turn's reader", async () => {
  sandbox.reset(surface);
  const r = rig([{ op: "raw", text: '{"type":"assistant","parent_tool_use_id":null}\n' }, { op: "hang" }], {
    deaf: true,
    ignoreTerm: true,
  });
  const started = Date.now();
  const abort = new AbortController();
  const running = r.run(r.admission("Go."), abort.signal, r.seat());
  // The reader threw within some hundred ms (323 ms in process before the fix): 5 s shows that it does not.
  const how = await outcomeWithin(running, 5_000);
  const ended = r.harnessLog.filter((l) => l.includes("claude-ended"));
  console.log(
    `L-4 measured: run ${how} after ${Date.now() - started} ms; claude-ended lines: ${ended.map((l) => l.slice(0, 220)).join(" | ")}`,
  );
  // The hostile program hangs: the run's abort ends the Turn, and nothing of it stays.
  abort.abort();
  assert.notEqual(await outcomeWithin(running, 30_000), "pending", "the Turn did not end at its abort");
  assert.ok(!ended.some((l) => /TypeError|Cannot read|undefined/.test(l)), "the reader threw on a malformed message");
});

test("H-9 (1): when the guest agent never sends `exit` after SIGKILL, the Turn still withdraws its token and ends", async () => {
  sandbox.reset(surface);
  const before = registered.length;
  // A hostile `jr2-guest`: it carries the process's output, and never says that the process exited.
  const bound = <T extends object>(target: T, over: Partial<T>): T =>
    new Proxy(target, {
      get(t, key) {
        if (key in over) return (over as Record<PropertyKey, unknown>)[key];
        const value = Reflect.get(t, key, t) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(t) : value;
      },
    });
  const hostileGuest = (children: ChildPolicy): ChildPolicy => ({
    ...children,
    spawner: bound(children.spawner, {
      spawn: ((...args: Parameters<ChildPolicy["spawner"]["spawn"]>) => {
        const spawned = children.spawner.spawn(...args);
        if (!(args[0] as { guestHarness?: boolean }).guestHarness) return spawned;
        return bound(spawned, { exited: new Promise<never>(() => {}) } as Partial<typeof spawned>);
      }) as ChildPolicy["spawner"]["spawn"],
    }),
  });
  // The trigger: a malformed message ends the reader's loop with no result (L-4).
  const r = rig([{ op: "raw", text: '{"type":"assistant","parent_tool_use_id":null}\n' }, { op: "hang" }], {
    hostileGuest,
  });
  const abort = new AbortController();
  const running = r.run(r.admission("Go."), abort.signal, r.seat());
  const first = await outcomeWithin(running, 10_000);
  const tokenWithdrawn = () => registered.length > before && withdrawn.includes(registered.at(-1)!.id);
  const afterTen = tokenWithdrawn();
  // The run's abort (the Orchestrator's sweep, a stopping Harness) is the last thing that could end it.
  abort.abort();
  const second = await outcomeWithin(running, 10_000);
  console.log(
    `H-9(1) measured: after 10 s the run is ${first} and the token is withdrawn: ${afterTen}; ` +
      `10 s after the run's abort the run is ${second} and the token is withdrawn: ${tokenWithdrawn()}`,
  );
  assert.ok(
    tokenWithdrawn(),
    "the Turn's token is still live in proxy 20 s after claude's stream ended, and after the run's abort",
  );
  assert.notEqual(second, "pending", "the Submission never ended");
});

// ─── M-7, M-8 ────────────────────────────────────────────────────────────────

test("M-7: the Harness's log does not hold a live Turn token that claude wrote to stderr", async () => {
  sandbox.reset(surface);
  const before = registered.length;
  const r = rig([
    { op: "stderr", text: "fatal: key=${TOKEN}\n" },
    { op: "exit", code: 1 },
  ]);
  let liveAtLog: boolean | undefined;
  const how = await outcomeWithin(
    (async () => {
      const p = r.run(r.admission("Go."), new AbortController().signal, r.seat());
      await until(() => r.harnessLog.some((l) => l.includes("claude-ended")), "the claude-ended line", 20_000);
      liveAtLog = !withdrawn.includes(registered.at(-1)!.id);
      await p;
    })(),
    60_000,
  );
  const token = registered.length > before ? registered.at(-1)!.token : "(none)";
  const leaked = r.harnessLog.filter((l) => l.includes(token));
  console.log(
    `M-7 measured: run ${how}; log lines that hold the whole token: ${leaked.length}; the token was live when the first line was written: ${liveAtLog}; line: ${leaked[0]?.replace(token, "<TOKEN>").slice(0, 200)}`,
  );
  assert.equal(leaked.length, 0, "the Turn's token is in the Harness's log");
});

test("M-8: a failure text from the Sandbox that names a 429, with no failed call counted by proxy, does not start with the provider-limit prefix that the Orchestrator keys on", async () => {
  sandbox.reset(surface);
  const r = rig([{ op: "result", subtype: "success", is_error: true, text: "API Error: 429 rate limit exceeded" }]);
  const conversation = new Conversation(AGENT, surface.instanceId, r.run);
  conversation.admit(r.admission("Fail with words."));
  await conversation.idle();
  const [settlement] = conversation.historyView().settlements;
  console.log(`M-8 measured: settlement ${JSON.stringify(settlement?.error)}`);
  assert.equal(settlement!.error?.provider, undefined);
  assert.ok(
    !(settlement!.error?.message ?? "").startsWith("provider limit"),
    `actor.ts providerLimitReason() reads this message as a provider limit: ${settlement!.error?.message}`,
  );
});

// ─── H-6 ─────────────────────────────────────────────────────────────────────

/** Run `fn` and sample this process's memory: the peak rise of RSS, in bytes. */
async function peakRise(fn: () => Promise<unknown>): Promise<{ rise: number; how: string }> {
  global.gc?.();
  const base = process.memoryUsage().rss;
  let peak = base;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
  const how = await outcomeWithin(fn(), 120_000);
  clearInterval(timer);
  peak = Math.max(peak, process.memoryUsage().rss);
  return { rise: peak - base, how };
}

// The Harness reads one line of `claude` up to 16 MiB after its filter (`MAX_CLAUDE_LINE`, the
// report's 7.10), which keeps no string above 4 MiB, and scans one line up to 128 MiB before the
// filter (`claude-line-filter.ts`). The Agent SDK holds that much of a line in a few copies (its
// buffer, its string, the frames' garbage), and the measured rise is 87 to 120 MiB on a quiet host. So
// the bound is 12 lines' worth: above what a loaded host shows, below the flood's size, and it does
// not grow with the flood (670 MiB for 256 MiB before H-6's fix).
test("H-6 (1): one stdout line of 256 MiB with no newline does not grow the Harness by more than 192 MiB", async () => {
  sandbox.reset(surface);
  const r = rig([{ op: "flood", bytes: 256 * MiB }, { op: "result" }]);
  const { rise, how } = await peakRise(() => r.run(r.admission("Go."), new AbortController().signal, r.seat()));
  const sent = r.entries().find((e) => e.kind === "flood-end") !== undefined;
  console.log(
    `H-6(1) measured: run ${how}; the program wrote all 256 MiB: ${sent}; the Harness's RSS rose by ${(rise / MiB).toFixed(0)} MiB at the peak`,
  );
  assert.ok(!sent, "the Harness read the whole line: the program wrote all of it");
  assert.match(how, /a line of more than 16 MiB on its stdout, so/);
  assert.ok(rise < 192 * MiB, `the Harness held ${(rise / MiB).toFixed(0)} MiB for one line of the Sandbox's stdout`);
});

test("H-6 (1s): one stdout line of 256 MiB that is one string with no end does not grow the Harness by more than 128 MiB", async () => {
  sandbox.reset(surface);
  const r = rig([{ op: "raw", text: '{"type":"user","x":"' }, { op: "flood", bytes: 256 * MiB }, { op: "result" }]);
  const { rise, how } = await peakRise(() => r.run(r.admission("Go."), new AbortController().signal, r.seat()));
  const sent = r.entries().find((e) => e.kind === "flood-end") !== undefined;
  console.log(
    `H-6(1s) measured: run ${how}; the program wrote all 256 MiB: ${sent}; the Harness's RSS rose by ${(rise / MiB).toFixed(0)} MiB at the peak`,
  );
  assert.ok(!sent, "the Harness read the whole line: the program wrote all of it");
  assert.match(how, /a line of more than 128 MiB on its stdout, before the strings above 4 MiB are left out/);
  assert.ok(rise < 128 * MiB, `the Harness held ${(rise / MiB).toFixed(0)} MiB for one line of the Sandbox's stdout`);
});

test("H-6 (legal): a line of 36 MB that holds a Read of a PDF of 18 MB two times, as claude prints it, does not fail the Turn", async () => {
  sandbox.reset(surface);
  const r = rig([
    { op: "toolResult", bytes: 18_000_000 },
    { op: "assistant", id: "msg_after", blocks: [{ type: "text", text: "read the PDF" }] },
    { op: "result" },
  ]);
  const { rise, how } = await peakRise(() => r.run(r.admission("Go."), new AbortController().signal, r.seat()));
  const sent = r.entries().find((e) => e.kind === "tool-result-end") !== undefined;
  console.log(
    `H-6(legal) measured: run ${how}; the line was sent: ${sent}; RSS rose by ${(rise / MiB).toFixed(0)} MiB`,
  );
  assert.equal(how, "resolved");
  assert.ok(sent, "the program wrote the whole line");
  assert.ok(
    r.history.some((m) => m.text === "read the PDF"),
    "the model answer after the line was read",
  );
});

test("H-6 (2): 192 model answers of 1 MiB each do not put more than 16 MiB in the conversation's memory and files", async () => {
  sandbox.reset(surface);
  const r = rig([{ op: "messages", count: 192, size: MiB }, { op: "result" }]);
  const { rise, how } = await peakRise(() => r.run(r.admission("Go."), new AbortController().signal, r.seat()));
  const kept = r.history.reduce((n, m) => n + (m.text?.length ?? 0), 0);
  const printed = r.printed.reduce((n, c) => n + c.length, 0);
  const disk = dirBytes(r.conversationDir);
  console.log(
    `H-6(2) measured: run ${how}; history holds ${(kept / MiB).toFixed(0)} MiB, the printer got ${(printed / MiB).toFixed(0)} MiB, ` +
      `the conversation folder holds ${(disk / MiB).toFixed(0)} MiB, RSS rose by ${(rise / MiB).toFixed(0)} MiB`,
  );
  assert.ok(
    kept < 16 * MiB,
    `the conversation holds ${(kept / MiB).toFixed(0)} MiB of text from one Turn of the Sandbox`,
  );
});

rt("H-6 (3): 5000 `system/init` messages do not make 5000 synchronous writes of the session's id", async () => {
  sandbox.reset(surface);
  const r = rig([{ op: "inits", count: 5000 }, { op: "result" }]);
  const started = Date.now();
  let longest = 0;
  let last = Date.now();
  const tick = setInterval(() => {
    longest = Math.max(longest, Date.now() - last - 10);
    last = Date.now();
  }, 10);
  const abort = new AbortController();
  const running = r.run(r.admission("Go."), abort.signal, r.seat());
  const how = await outcomeWithin(running, 120_000);
  clearInterval(tick);
  abort.abort();
  await outcomeWithin(running, 30_000);
  console.log(
    `H-6(3) measured: run ${how} in ${Date.now() - started} ms for 5000 inits; the longest stall of the event loop was ${longest} ms`,
  );
  assert.ok(longest < 1000, `the event loop stalled ${longest} ms`);
});

// ─── section 5 of the report: session path confinement (expected to HOLD) ────

test("holds: a session id from the Sandbox that is no UUID names no file in the Custodian", async () => {
  const { ClaudeSession } = await import("../../src/claude-code/claude-session.ts");
  const root = mkdtempSync(join(tmpdir(), "jr2-redteam-session-"));
  const dir = join(root, "engine");
  mkdirSync(dir);
  const session = new ClaudeSession(dir, "proj", () => {});
  for (const hostile of [
    "../../escape",
    "/etc/passwd",
    "a/b",
    "..",
    "x".repeat(4096),
    "00000000-0000-0000-0000-00000000000g",
  ]) {
    session.set(hostile);
  }
  assert.equal(session.id, undefined, "no hostile id was kept");
  assert.deepEqual(readdirSync(root), ["engine"]);
  assert.deepEqual(readdirSync(dir), []);
  session.set("3f2b1c9e-8a7d-4e6f-9b0a-1c2d3e4f5a6b");
  assert.deepEqual(readdirSync(dir), ["state.json"]);
});

// ─── H-9 with the REAL guest agent ───────────────────────────────────────────

test("H-9 (1b): with the real guest agent, a malformed message followed by more output does not leave the Turn's token live", async () => {
  sandbox.reset(surface);
  const before = registered.length;
  // The malformed message ends the reader's loop (L-4). The bytes after it fill the stdout stream that
  // no one reads now, so the Harness pauses the spawn and never resumes it. A paused spawn's `exit`
  // frame waits for the resume (`readOutput`, packages/custodian/internal/spawner/spawner.go), so it never comes.
  const r = rig([
    { op: "raw", text: '{"type":"assistant","parent_tool_use_id":null}\n' },
    { op: "flood", bytes: 8 * MiB },
    { op: "hang" },
  ]);
  const abort = new AbortController();
  const running = r.run(r.admission("Go."), abort.signal, r.seat());
  const first = await outcomeWithin(running, 20_000);
  const tokenWithdrawn = () => registered.length > before && withdrawn.includes(registered.at(-1)!.id);
  const afterTwenty = tokenWithdrawn();
  abort.abort();
  const second = await outcomeWithin(running, 15_000);
  console.log(
    `H-9(1b) measured (real jr2-guest, no hostile channel): after 20 s the run is ${first} and the token is withdrawn: ${afterTwenty}; ` +
      `15 s after the run's abort the run is ${second} and the token is withdrawn: ${tokenWithdrawn()}; ` +
      `claude-ended lines: ${r.harnessLog.filter((l) => l.includes("claude-ended")).length}`,
  );
  assert.ok(
    tokenWithdrawn(),
    "the Turn's token is still live in proxy 35 s after the stream ended, and after the run's abort",
  );
  assert.notEqual(second, "pending", "the Submission never ended");
});
