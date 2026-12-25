// Conformance of the Claude Code Turn (ADR-0086): `runClaudeCodeSubmissionFor` through the REAL Agent
// SDK at the exact pin, a REAL guest agent that starts the process, the Menu over mutual TLS from a
// fake Orchestrator's listener for Harnesses, and a FAKE `claude` (`fixtures/fake-claude.mjs`) that
// speaks the SDK's protocol and plays a script of model answers. A fake loopback of `proxy` takes
// each Turn's token and answers what the Turn spent (W2).

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_RESTARTED,
  claudeVersionIn,
  runClaudeCodeSubmissionFor,
  settleHoldMs,
  TURN_ENDED_REASON,
} from "../../src/claude-code/claude-turn.ts";
import { projectDirName } from "../../src/claude-code/claude-session.ts";
import { Conversation, RunawayError, TURN_OVER, type SubmissionSeat } from "../../src/turn/conversation.ts";
import { guestTurnsAt, WITHDRAW_MS } from "../../src/claude-code/guest-turns.ts";
import {
  cutPickResult,
  stalePickResult,
  turnOverResult,
  unreadAnswerResult,
  type Surface,
} from "../../src/turn/menu.ts";
import { modelsFor } from "../../src/provider/provider.ts";
import { engineSeat } from "../../src/engine/record.ts";
import type { AgentDefinition } from "@jr2/agent-protocol/wire";
import type { AdmissionRequest, HistoryMessage, SubmissionUsage } from "@jr2/agent-protocol/wire";
import { testChildren } from "../support/children.ts";
import { severKeepAliveSockets, startFakeOrchestrator, until, type FakeOrchestrator } from "../support/rig.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "fake-claude.mjs");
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

// ─── the fake loopback of `proxy` ───────────────────────────────────────────

type Registration = { id: string; token: string; target: string; standIn?: string; models: string[] };
const registered: Registration[] = [];
const withdrawn: string[] = [];
/** When `proxy` answered the withdraw of each Turn, by its id. */
const withdrawnAt = new Map<string, number>();
/** How long the fake `proxy` takes to answer a withdraw: a test of the order sets it. */
let withdrawDelayMs = 0;
/** The `failed` of the fake `proxy`'s answer to a withdraw: the Turn's calls that failed upstream. */
let withdrawFailed: { limit: number; other: number } | undefined;
/** The fake `proxy` refuses each withdraw with a 404, so the withdraw fails at once. */
let withdrawRefused = false;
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
        const id = decodeURIComponent(m[1]!);
        if (withdrawRefused || !registered.some((r) => r.id === id) || withdrawn.includes(id)) {
          res.writeHead(404).end("{}");
          return;
        }
        withdrawn.push(id);
        setTimeout(() => {
          withdrawnAt.set(id, Date.now());
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              byModel: {
                "claude-sonnet-5-5": { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 100, requests: 2 },
                "claude-haiku-5-5": { input: 300, output: 50, cacheRead: 0, cacheWrite: 0, requests: 1 },
              },
              ...(withdrawFailed === undefined ? {} : { failed: withdrawFailed }),
            }),
          );
        }, withdrawDelayMs);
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

// ─── one scenario's rig ─────────────────────────────────────────────────────

type Answer =
  | { text: string }
  | { tools: { name: string; input?: Record<string, unknown> }[]; ignoreStop?: boolean }
  | { hang: true; deaf?: boolean }
  | { exit: number; dropSession?: boolean; stderr?: string }
  | { fail: string };

type LogEntry = Record<string, unknown> & { kind: string };

function rig(
  answers: Answer[],
  opts: {
    version?: string;
    noVersion?: boolean;
    versionDelayMs?: number;
    stepBudget?: number;
    identicalCallLimit?: number;
    /** Each chunk that the Turn prints, as it prints it. */
    onPrint?: (chunk: string) => void;
    /** The fake does not exit at the end of its input, and sends a late turn after this time. */
    lingerMs?: number;
    /** The fake sends a success result with an empty text before it answers each prompt. */
    earlyResult?: boolean;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "jr2-claude-conf-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const work = join(root, "work");
  mkdirSync(work);
  const home = join(root, "home");
  mkdirSync(home);
  const log = join(root, "fake.jsonl");
  const script = join(root, "script.json");
  writeFileSync(
    script,
    JSON.stringify({
      version: opts.version ?? "2.1.346",
      noVersion: opts.noVersion === true,
      versionDelayMs: opts.versionDelayMs ?? 0,
      lingerMs: opts.lingerMs ?? 0,
      earlyResult: opts.earlyResult === true,
      log,
      answers,
    }),
  );
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const children = testChildren({
    work,
    home,
    env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, FAKE_CLAUDE_SCRIPT: script },
  });
  const conversationDir = join(root, "conversation");
  const printed: string[] = [];
  const history: HistoryMessage[] = [];
  const harnessLog: string[] = [];
  const instanceId = surface.instanceId;
  const run = runClaudeCodeSubmissionFor({
    models,
    menu: { url: sandbox.reach.url, fetch: sandbox.reach.fetch, retryWindowMs: 50, retryInitialMs: 1 },
    children,
    guestTurns: guestTurnsAt(loopback),
    agentName: AGENT,
    instanceId,
    appendMessage: (m) => history.push(m),
    engineSeat: engineSeat(
      conversationDir,
      () => history,
      (err) => {
        throw err;
      },
    ),
    printerOut: {
      write: (chunk) => {
        printed.push(chunk);
        opts.onPrint?.(chunk);
      },
    },
    endGraceMs: 1000,
    log: (line) => harnessLog.push(line),
    ...(opts.stepBudget !== undefined ? { stepBudget: opts.stepBudget } : {}),
    ...(opts.identicalCallLimit !== undefined ? { identicalCallLimit: opts.identicalCallLimit } : {}),
  });
  const spent: SubmissionUsage[] = [];
  /** The bound of each hold of the Settlement. */
  const holds: number[] = [];
  /** How many times a Turn said that its Usage was lost. */
  const lost = { count: 0 };
  const seat = (): SubmissionSeat => ({
    waiting: () => {},
    cut: new AbortController().signal,
    spent: (u) => spent.push(u),
    lost: () => {
      lost.count++;
    },
    holdSettlement: (boundMs) => (holds.push(boundMs), () => {}),
  });
  const entries = (): LogEntry[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as LogEntry)
      : [];
  const admission = (message: string, def: AgentDefinition = definition): AdmissionRequest => ({
    definition: def,
    message,
    cwd: work,
    slot: "run-1/coder",
  });
  return {
    root,
    home,
    work,
    children,
    conversationDir,
    run,
    seat,
    spent,
    holds,
    lost,
    entries,
    printed,
    history,
    harnessLog,
    admission,
  };
}

const sessionFiles = (home: string): string[] => {
  const dir = join(home, ".claude", "projects", projectDirName(AGENT, surface.instanceId));
  return existsSync(dir) ? readdirSync(dir) : [];
};

// ─── the scenarios ──────────────────────────────────────────────────────────

test("a Menu pick ends the Turn: the guest harness stops at the step boundary with no interrupt, and the token is withdrawn with the usage priced (ADR-0086, ADR-0024)", async () => {
  sandbox.reset(surface);
  const before = registered.length;
  const r = rig([{ tools: [{ name: "mcp__jr2__finish", input: { summary: "all done" } }] }, { text: "never read" }]);
  // The Harness's env holds the Stand-in of the provider's key (ADR-0059): the Turn gives it to proxy.
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "jr2-held-ANTHROPIC_API_KEY";
  let ended;
  try {
    ended = await r.run(r.admission("Fix the bug."), new AbortController().signal, r.seat());
  } finally {
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = key;
  }
  assert.equal(ended, TURN_OVER);
  assert.deepEqual(sandbox.delivered, [{ type: "finish", summary: "all done" }]);
  const entries = r.entries();
  assert.ok(!entries.some((e) => e.kind === "interrupt"), "no interrupt replaces the pick's receipt");
  const batch = entries.find((e) => e.kind === "batch")!;
  assert.equal(batch.stopped, TURN_ENDED_REASON, "the PostToolBatch hook stopped claude");

  // The token: registered with the Turn's models, the target and the Stand-in, then withdrawn.
  assert.equal(registered.length, before + 1);
  const reg = registered.at(-1)!;
  assert.equal(reg.target, "model-anthropic");
  assert.equal(reg.standIn, "jr2-held-ANTHROPIC_API_KEY");
  assert.deepEqual(reg.models, ["claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.match(reg.token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(withdrawn.includes(reg.id));
  // The Settlement waits for the usage longer than the grace and the withdraw together.
  assert.deepEqual(r.holds, [settleHoldMs(1000, WITHDRAW_MS)]);
  // The usage comes from proxy's count, priced from the catalog.
  assert.equal(r.spent.length, 1);
  const u = r.spent[0]!;
  assert.deepEqual([u.input, u.output, u.cacheRead, u.cacheWrite], [1300, 250, 5000, 100]);
  assert.ok(u.cost > 0);
  // By model: each id that proxy counted, under the specifier of the Turn's model with that id.
  assert.deepEqual(Object.keys(u.byModel ?? {}).sort(), ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5"]);
  assert.equal(u.byModel?.["anthropic/claude-sonnet-5-5"]?.input, 1000);
  assert.equal(u.byModel?.["anthropic/claude-haiku-5-5"]?.input, 300);
  assert.equal(r.lost.count, 0);

  // The process: the flags and the env of ADR-0086.
  const start = entries.find((e) => e.kind === "start")!;
  const argv = start.argv as string[];
  assert.ok(argv.includes("--model=claude-sonnet-5-5"), argv.join(" "));
  assert.ok(argv.includes("--effort=low"));
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(argv.includes("--setting-sources=user,project,local"));
  assert.ok(
    argv.includes(
      "--disallowedTools=AskUserQuestion,EnterPlanMode,ScheduleWakeup,CronCreate,CronDelete,CronList,Monitor,Workflow,WebSearch",
    ),
  );
  const env = start.env as Record<string, string>;
  assert.equal(env.ANTHROPIC_BASE_URL, "https://model.jr2.internal");
  assert.equal(env.ANTHROPIC_API_KEY, reg.token);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5-5");
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5-5");
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-sonnet-5-5");
  assert.equal(env.CLAUDE_CONFIG_DIR, join(r.home, ".claude"));
  assert.equal(env.CLAUDE_CODE_PROJECT_DIR_NAME, projectDirName(AGENT, surface.instanceId));
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
  // Only extraModels "none" forces the subagents' model: empty is "not set", and a repo cannot set it.
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "");
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, "0");
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, "");
  // jr2's settings at the flag tier, and the Briefing appended to the system prompt.
  const init = entries.find((e) => e.kind === "initialize")!;
  const flag = init.settings as { env: Record<string, string>; apiKeyHelper?: string };
  assert.equal(flag.env.ANTHROPIC_BASE_URL, "https://model.jr2.internal");
  assert.equal(flag.env.CLAUDE_CODE_SUBAGENT_MODEL, "");
  assert.equal(flag.apiKeyHelper, "", "no settings file runs a command for the key");
  assert.match(String(init.appendSystemPrompt), /^You write code\.\n\n<jr2-briefing>/);
  // The Menu: an SDK MCP server named jr2, each tool always loaded.
  const tools = entries.find((e) => e.kind === "tools")!.listed as Record<
    string,
    { name: string; alwaysLoad: boolean }[]
  >;
  assert.deepEqual(
    tools.jr2!.map((t) => [t.name, t.alwaysLoad]),
    [
      ["finish", true],
      ["ask_review", true],
    ],
  );
  // The Turn part is read last.
  const prompt = String(entries.find((e) => e.kind === "prompt")!.text);
  assert.match(prompt, /^Fix the bug\.\n\n<jr2-turn>\n[\s\S]*Allowed now[\s\S]*<\/jr2-turn>$/);

  // The record: marked as data of the Sandbox, the pick and its answer as pi's are printed.
  const log = r.printed.join("");
  assert.match(
    log,
    /\[coder\] \[run-1\/machine\.coding\/coder\/s1\] \[guest harness\] claude-code 2\.1\.346, model claude-sonnet-5-5, effort low/,
  );
  assert.match(log, /\[finish\] \{"summary":"all done"\}/);
  assert.match(log, /\[finish answer\]/);
  assert.deepEqual(r.history[0], { role: "user", text: prompt });
});

test("a second pick of one model answer is refused as stale, and a model that stops after it completes the Submission (ADR-0024)", async () => {
  sandbox.reset(surface);
  sandbox.answerWith(() => ({ moved: true, turnComplete: false, allowed: ["finish", "ask_review"] }));
  const r = rig([
    {
      tools: [
        { name: "mcp__jr2__ask_review", input: {} },
        { name: "mcp__jr2__finish", input: { summary: "x" } },
      ],
    },
    { text: "I wait for the review." },
  ]);
  const ended = await r.run(r.admission("Do it."), new AbortController().signal, r.seat());
  assert.equal(ended, undefined, "the Submission completes");
  assert.deepEqual(sandbox.delivered, [{ type: "ask_review" }]);
  const results = r.entries().filter((e) => e.kind === "tool-result");
  // The MCP server refuses it, so the model reads the refusal as it is: no hook frame.
  assert.equal(results[1]!.denied, false);
  assert.equal(results[1]!.isError, true);
  assert.equal(results[1]!.text, stalePickResult("mcp__jr2__ask_review"), "the refusal names the first pick");
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("a call after the pick that ended the Turn, in the same model answer, is refused (ADR-0024)", async () => {
  sandbox.reset(surface);
  const r = rig([
    {
      tools: [
        { name: "mcp__jr2__finish", input: { summary: "x" } },
        { name: "Bash", input: { command: "rm -rf ." } },
      ],
    },
  ]);
  // No interrupt: the Bash call reaches the PreToolUse hook after the Turn ended.
  const ended = await r.run(r.admission("Do it."), new AbortController().signal, r.seat());
  assert.equal(ended, TURN_OVER);
  const bash = r.entries().find((e) => e.kind === "tool-result" && e.name === "Bash")!;
  assert.equal(bash.denied, true);
  // A call of Claude Code's own tools is refused by the hook, in Claude Code's frame (ADR-0086).
  assert.equal(bash.text, `PreToolUse:Bash hook error: ${turnOverResult()}`);
  assert.ok(!r.entries().some((e) => e.kind === "interrupt"));
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("the pick's receipt stays in the session as the call's result, and the next Submission reads it and why claude stopped (ADR-0086, ADR-0024)", async () => {
  sandbox.reset(surface);
  const r = rig([{ tools: [{ name: "mcp__jr2__finish", input: { summary: "done" } }] }, { text: "next" }]);
  assert.equal(await r.run(r.admission("Do it."), new AbortController().signal, r.seat()), TURN_OVER);
  await r.run(r.admission("Again."), new AbortController().signal, r.seat());
  const resumed = r.entries().find((e) => e.kind === "resumed")!;
  const kept = resumed.entries as { type: string; text?: string; isError?: boolean }[];
  const receipt = kept.find((e) => e.type === "tool_result")!;
  assert.equal(receipt.isError, false);
  assert.match(String(receipt.text), /your turn is over/);
  assert.ok(
    kept.some((e) => e.type === "system" && e.text === `PostToolBatch hook stopped continuation: ${TURN_ENDED_REASON}`),
  );
  assert.ok(!JSON.stringify(kept).includes("doesn't want to proceed"), "no text says that the user rejected the pick");
  assert.ok(!JSON.stringify(kept).includes("[Request interrupted"));
});

test("a claude that does not stop at the step boundary after the pick is interrupted after the grace, and the token is withdrawn before its input closes (ADR-0086)", async () => {
  sandbox.reset(surface);
  const r = rig([{ tools: [{ name: "mcp__jr2__finish", input: { summary: "x" } }], ignoreStop: true }, { hang: true }]);
  const ended = await r.run(r.admission("Do it."), new AbortController().signal, r.seat());
  assert.equal(ended, TURN_OVER);
  const entries = r.entries();
  assert.ok(
    entries.some((e) => e.kind === "interrupt"),
    "the fallback interrupted claude",
  );
  const id = registered.at(-1)!.id;
  assert.ok(withdrawn.includes(id));
  const closed = entries.find((e) => e.kind === "stdin-closed")!;
  assert.ok((closed.at as number) >= withdrawnAt.get(id)!, "the token was withdrawn before the input closed");
});

test("a change of the Allowed picks reaches the model at the step boundary, once after all the calls of a model answer (ADR-0029, ADR-0086)", async () => {
  sandbox.reset(surface);
  sandbox.surfaceByRead((read) => (read === 1 ? { ...surface, allowed: ["ask_review"] } : surface));
  const r = rig([
    {
      tools: [
        { name: "Bash", input: { command: "ls" } },
        { name: "Read", input: { file_path: "a" } },
      ],
    },
    { text: "done" },
  ]);
  const ended = await r.run(r.admission("Look around."), new AbortController().signal, r.seat());
  assert.equal(ended, undefined);
  const batches = r.entries().filter((e) => e.kind === "batch");
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0]!.calls, ["Bash", "Read"]);
  const contexts = batches[0]!.contexts as string[];
  assert.equal(contexts.length, 1);
  // What the model reads, last in its next request: Claude Code's frame, then the text.
  const prefix = "PostToolBatch hook additional context: ";
  assert.ok(contexts[0]!.startsWith(prefix), contexts[0]!);
  const text = contexts[0]!.slice(prefix.length);
  assert.match(text, /The workflow's state changed since you last read the Allowed picks/);
  assert.match(text, /mcp__jr2__finish/);
  // It is printed and recorded as the user message that it is.
  assert.ok(r.history.some((m) => m.role === "user" && m.text === text));
});

test("a model answer whose last call is refused still has its step boundary (ADR-0086)", async () => {
  sandbox.reset(surface);
  sandbox.answerWith(() => ({ moved: true, turnComplete: false, allowed: ["finish", "ask_review"] }));
  // The read of the surface at the step boundary shows a change of the Allowed picks.
  sandbox.surfaceByRead((read) => (read === 1 ? surface : { ...surface, allowed: ["finish"] }));
  const r = rig([
    {
      tools: [
        { name: "mcp__jr2__ask_review", input: {} },
        { name: "mcp__jr2__ask_review", input: {} },
      ],
    },
    { text: "done" },
  ]);
  await r.run(r.admission("Ask."), new AbortController().signal, r.seat());
  const results = r.entries().filter((e) => e.kind === "tool-result");
  assert.equal(results[1]!.text, stalePickResult("mcp__jr2__ask_review"));
  const batch = r.entries().find((e) => e.kind === "batch")!;
  assert.equal((batch.contexts as string[]).length, 1, "the step text follows the refused call");
});

test("the Runaway watch counts the tool calls that the stream shows, and a trip refuses the later calls and stops the guest harness with no interrupt (ADR-0035)", async () => {
  sandbox.reset(surface);
  const r = rig(
    [
      {
        tools: [
          { name: "Bash", input: { command: "ls" } },
          { name: "Bash", input: { command: "ls" } },
          { name: "Bash", input: { command: "ls" } },
        ],
      },
      { text: "never" },
    ],
    { identicalCallLimit: 2 },
  );
  await assert.rejects(r.run(r.admission("Go."), new AbortController().signal, r.seat()), (err: unknown) => {
    assert.ok(err instanceof RunawayError);
    assert.match(err.message, /repeated an identical tool call 2 times/);
    return true;
  });
  const entries = r.entries();
  assert.ok(!entries.some((e) => e.kind === "interrupt"));
  const ran = entries.filter((e) => e.kind === "tool-result" && e.denied === false);
  assert.ok(ran.length <= 1, "no call after the trip runs");
  const refused = entries.filter((e) => e.kind === "tool-result" && e.denied === true);
  assert.ok(refused.length >= 1);
  for (const e of refused) assert.match(String(e.text), /^PreToolUse:Bash hook error: repeated an identical tool call/);
  assert.equal(entries.find((e) => e.kind === "batch")!.stopped, TURN_ENDED_REASON);
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("an abort while the model answer does not come: the guest harness is interrupted after the grace, its process ends, and the token is withdrawn", async () => {
  sandbox.reset(surface);
  const r = rig([{ hang: true }]);
  const abort = new AbortController();
  const done = r.run(r.admission("Wait."), abort.signal, r.seat());
  await until(() => r.entries().some((e) => e.kind === "hang"), "the model answer to hang");
  abort.abort();
  await assert.rejects(done, /aborted/);
  assert.ok(r.entries().some((e) => e.kind === "interrupt"));
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("an abort while a pick waits for its answer: the pick answers that its answer went unread, and the guest harness stops with no interrupt (ADR-0086, ADR-0002)", async () => {
  sandbox.reset(surface);
  sandbox.answerWith((event) => ({
    moved: true,
    turnComplete: false,
    allowed: [],
    outstanding: true,
    event: event.type,
  }));
  sandbox.pollWith(() => new Promise<never>(() => {}));
  const r = rig([{ tools: [{ name: "mcp__jr2__ask_review", input: {} }] }, { text: "never" }]);
  const abort = new AbortController();
  const done = r.run(r.admission("Ask."), abort.signal, r.seat());
  await until(() => sandbox.polls.length > 0, "the pick's answer to be polled");
  abort.abort();
  await assert.rejects(done, /aborted/);
  const entries = r.entries();
  assert.ok(!entries.some((e) => e.kind === "interrupt"));
  const pick = entries.find((e) => e.kind === "tool-result")!;
  assert.equal(pick.text, unreadAnswerResult("mcp__jr2__ask_review"));
  assert.equal(entries.find((e) => e.kind === "batch")!.stopped, TURN_ENDED_REASON);
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("an abort after the token was given and before claude started: claude does not start, and the token is withdrawn (ADR-0086)", async () => {
  sandbox.reset(surface);
  const abort = new AbortController();
  // The `[guest harness]` line prints after proxy took the token, and before claude starts.
  const r = rig([{ text: "never" }], { onPrint: (chunk) => chunk.includes("[guest harness]") && abort.abort() });
  await assert.rejects(r.run(r.admission("Go."), abort.signal, r.seat()), /aborted/);
  assert.ok(!r.entries().some((e) => e.kind === "start"), "no claude started");
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("the token is withdrawn before claude ends: before its input closes at the result, and before the Harness ends a claude that does not answer (ADR-0086)", async () => {
  sandbox.reset(surface);
  // Longer than the grace (1000 ms). The result path waits for the withdraw. The stop path sends the
  // interrupt, and after a grace waits at most a grace for the withdraw, and then at most a grace for
  // the process to exit before it ends it. So this delay, between two graces and three, ends the
  // process after the withdraw only if the stop path waits for the withdraw: without that wait the
  // process ends at two graces, before it.
  withdrawDelayMs = 2500;
  try {
    // The result: the Turn waits for the withdraw, then closes the input.
    const a = rig([{ text: "done" }]);
    await a.run(a.admission("Say it."), new AbortController().signal, a.seat());
    const aId = registered.at(-1)!.id;
    const aClosed = a.entries().find((e) => e.kind === "stdin-closed")!;
    assert.ok((aClosed.at as number) >= withdrawnAt.get(aId)!, "result: withdrawn, then the input closed");

    // A claude that answers nothing, not even the interrupt: the Turn waits for the withdraw
    // (bounded), then closes the input and ends the process.
    const b = rig([{ hang: true, deaf: true }]);
    const abort = new AbortController();
    const done = b.run(b.admission("Wait."), abort.signal, b.seat());
    await until(() => b.entries().some((e) => e.kind === "hang"), "the model answer to hang");
    abort.abort();
    await assert.rejects(done, /aborted/);
    const bId = registered.at(-1)!.id;
    // The SDK keeps the input open until a first result, so this claude learns of its end by SIGTERM.
    const bEnded = b.entries().find((e) => e.kind === "stdin-closed" || e.kind === "sigterm")!;
    assert.ok((bEnded.at as number) >= withdrawnAt.get(bId)!, "stop: withdrawn, then the process ended");
  } finally {
    withdrawDelayMs = 0;
  }
});

test("a claude that does not exit after its result is ended after the grace, and what it sends later is not the Turn's (ADR-0086)", async () => {
  sandbox.reset(surface);
  // As claude 2.1.346 does while a background task runs: no exit at the end of its input, then a
  // turn of its own on the withdrawn token, which fails.
  const r = rig([{ text: "I am done." }], { lingerMs: 6000 });
  const t0 = Date.now();
  const ended = await r.run(r.admission("Do it."), new AbortController().signal, r.seat());
  const ms = Date.now() - t0;
  assert.equal(ended, undefined, "the Submission completes");
  assert.ok(ms < 4000, `the Turn returned after ${ms} ms, within the grace (1000 ms) and the end of the process`);
  const entries = r.entries();
  assert.ok(
    entries.some((e) => e.kind === "sigterm"),
    "the Harness ended the process",
  );
  assert.ok(!entries.some((e) => e.kind === "late-turn"), "the process ended before its late turn");
  assert.ok(!r.history.some((m) => m.text.includes("401")), "nothing late is in the history");
  assert.ok(!r.printed.join("").includes("401"), "nothing late is printed");
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("a success result that comes before the model answered the prompt does not end the Turn (ADR-0086)", async () => {
  sandbox.reset(surface);
  // As a resumed claude 2.1.346 does when the end of its earlier process stopped a task.
  const r = rig([{ text: "The answer to the prompt." }], { earlyResult: true });
  const ended = await r.run(r.admission("Answer it."), new AbortController().signal, r.seat());
  assert.equal(ended, undefined, "the Submission completes");
  assert.ok(
    r.entries().some((e) => e.kind === "early-result"),
    "the early result came",
  );
  assert.ok(
    r.history.some((m) => m.role === "assistant" && m.text === "The answer to the prompt."),
    "the Turn read the model's answer to the prompt",
  );
});

test("a late turn of claude after its result is not recorded, and does not fail the Submission (ADR-0086)", async () => {
  sandbox.reset(surface);
  // The late turn comes within the grace: the Turn reads it from the stream and drops it.
  const r = rig([{ text: "I am done." }], { lingerMs: 200 });
  const ended = await r.run(r.admission("Do it."), new AbortController().signal, r.seat());
  assert.equal(ended, undefined, "the Submission completes");
  assert.ok(
    r.entries().some((e) => e.kind === "late-turn"),
    "the late turn came",
  );
  assert.ok(!r.history.some((m) => m.text.includes("401")), "nothing late is in the history");
  assert.ok(!r.printed.join("").includes("401"), "nothing late is printed");
});

test('workspace "read" turns off the tools that write files, and Bash stays (ADR-0028)', async () => {
  sandbox.reset(surface);
  const r = rig([{ text: "I only read." }]);
  await r.run(
    r.admission("Read.", {
      ...definition,
      workspace: "read",
      guestHarness: { name: "claude-code", extraModels: "none" },
    }),
    new AbortController().signal,
    r.seat(),
  );
  const start = r.entries().find((e) => e.kind === "start")!;
  assert.ok(
    (start.argv as string[]).includes(
      "--disallowedTools=AskUserQuestion,EnterPlanMode,ScheduleWakeup,CronCreate,CronDelete,CronList,Monitor,Workflow,WebSearch,Edit,Write,NotebookEdit",
    ),
  );
  const env = start.env as Record<string, string>;
  // extraModels "none": each alias and each subagent is the Turn's model.
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-sonnet-5-5");
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-sonnet-5-5");
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, "1");
  assert.deepEqual(registered.at(-1)!.models, ["claude-sonnet-5-5"]);
});

test("the conversation goes on in its session: the next Submission resumes it, and a session file that the Sandbox lost is put back from the copy (ADR-0086)", async () => {
  sandbox.reset(surface);
  const r = rig([{ text: "first" }, { text: "second" }, { text: "third" }]);
  await r.run(r.admission("One."), new AbortController().signal, r.seat());
  const first = r.entries().find((e) => e.kind === "start")!;
  assert.ok(!(first.argv as string[]).includes("--resume"));
  const files = sessionFiles(r.home);
  assert.equal(files.length, 1);
  const id = files[0]!.replace(/\.jsonl$/, "");
  // The id is in the Harness's state, and a copy of the file is in the Custodian.
  const state = JSON.parse(readFileSync(join(r.conversationDir, "engine", "claude-code", "state.json"), "utf8"));
  assert.equal(state.sessionId, id);
  assert.ok(existsSync(join(r.conversationDir, "engine", "claude-code", `${id}.jsonl`)));

  await r.run(r.admission("Two."), new AbortController().signal, r.seat());
  const starts = r.entries().filter((e) => e.kind === "start");
  assert.ok(
    (starts[1]!.argv as string[]).join(" ").includes(`--resume=${id}`),
    (starts[1]!.argv as string[]).join(" "),
  );

  // A new container: the file is gone from the Sandbox.
  rmSync(join(r.home, ".claude"), { recursive: true, force: true });
  await r.run(r.admission("Three."), new AbortController().signal, r.seat());
  const resumed = r.entries().filter((e) => e.kind === "resumed");
  assert.equal(resumed.length, 2);
  assert.ok((resumed[1]!.bytes as number) > 0, "the copy was put back");
  assert.ok(r.harnessLog.some((l) => l.includes("put its copy back")));
});

test("a claude that ends in the middle of a Turn is resumed once, with the text that the machine restarted (ADR-0061)", async () => {
  sandbox.reset(surface);
  const r = rig([
    { text: "earlier" },
    { tools: [{ name: "Bash", input: { command: "make" } }] },
    // A long stderr, whose cause is at its end, as a runtime's is when the process dies.
    { exit: 1, stderr: `${"x".repeat(3800)}\nError: ENOMEM: the real cause at the end\n` },
    { tools: [{ name: "mcp__jr2__finish", input: { summary: "ok" } }] },
  ]);
  await r.run(r.admission("Start."), new AbortController().signal, r.seat());
  const ended = await r.run(r.admission("Go on."), new AbortController().signal, r.seat());
  assert.equal(ended, TURN_OVER);
  // The Harness's line keeps the whole tail of claude's stderr, in parts: its end too (ADR-0087).
  const line = r.harnessLog.find((l) => l.startsWith(`jr2.harness action=claude-ended agent=${AGENT} `));
  assert.ok(line, r.harnessLog.join("\n"));
  assert.ok(!line.includes(" cut="), line);
  assert.match(
    line,
    /stderr13="x+\\nError: ENOMEM: the real cause at the end" msg="claude ended in the middle of a Turn"$/,
  );
  const prompts = r.entries().filter((e) => e.kind === "prompt");
  // The session in the Sandbox holds the Turn's prompt: the model reads the restart and the picks.
  const text = String(prompts.at(-1)!.text);
  assert.ok(text.startsWith(CLAUDE_RESTARTED));
  assert.match(text, /<jr2-turn>[\s\S]*Allowed now/);
  assert.ok(!text.includes("Go on."), "the session holds the task");
  assert.deepEqual(sandbox.delivered, [{ type: "finish", summary: "ok" }]);
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("a claude whose container restarted in the middle of a Turn is resumed from the copy, with the Turn's prompt again (ADR-0061)", async () => {
  sandbox.reset(surface);
  const r = rig([
    { text: "earlier" },
    { tools: [{ name: "Bash", input: { command: "make" } }] },
    { exit: 1, dropSession: true },
    { tools: [{ name: "mcp__jr2__finish", input: { summary: "ok" } }] },
  ]);
  await r.run(r.admission("Start."), new AbortController().signal, r.seat());
  const ended = await r.run(r.admission("Go on."), new AbortController().signal, r.seat());
  assert.equal(ended, TURN_OVER);
  // The copy of the end of the last Turn was put back: it does not hold this Turn's prompt.
  assert.ok(r.harnessLog.some((l) => l.includes("put its copy back")));
  const text = String(
    r
      .entries()
      .filter((e) => e.kind === "prompt")
      .at(-1)!.text,
  );
  assert.ok(text.startsWith(`${CLAUDE_RESTARTED}\n\nGo on.\n\n<jr2-turn>`), text);
  assert.match(text, /Allowed now/);
  assert.equal(r.entries().filter((e) => e.kind === "resumed").length, 2);
  assert.deepEqual(sandbox.delivered, [{ type: "finish", summary: "ok" }]);
});

test("a claude that ends in the first Turn before the model answered is resumed with the Turn's prompt again", async () => {
  sandbox.reset(surface);
  const r = rig([{ exit: 1 }, { tools: [{ name: "mcp__jr2__finish", input: { summary: "ok" } }] }]);
  const ended = await r.run(r.admission("Start."), new AbortController().signal, r.seat());
  assert.equal(ended, TURN_OVER);
  const prompts = r.entries().filter((e) => e.kind === "prompt");
  assert.equal(prompts.length, 2);
  assert.ok(String(prompts[1]!.text).startsWith(`${CLAUDE_RESTARTED}\n\nStart.\n\n<jr2-turn>`));
  assert.deepEqual(sandbox.delivered, [{ type: "finish", summary: "ok" }]);
});

test("a claude that ends twice in one Turn fails the Submission with each exit, and names no cause (C-3)", async () => {
  sandbox.reset(surface);
  const r = rig([{ exit: 1 }, { exit: 2 }]);
  // Workspace code can end `claude`: the text says what the Harness saw, not that the machine failed.
  await assert.rejects(r.run(r.admission("Go."), new AbortController().signal, r.seat()), (err: Error) => {
    assert.equal(
      err.message,
      "claude in the Sandbox ended two times in the middle of one Turn (exit code 1, then exit code 2), so the Turn fails (ADR-0061)",
    );
    return true;
  });
  assert.ok(withdrawn.includes(registered.at(-1)!.id));
});

test("a Sandbox Image with no claude, or a claude out of the range, fails the Submission with the version and the range, before a token is made (ADR-0086)", async () => {
  sandbox.reset(surface);
  const before = registered.length;
  const none = rig([], { noVersion: true });
  await assert.rejects(
    none.run(none.admission("Go."), new AbortController().signal, none.seat()),
    /no claude program[\s\S]*2\.1\.327 or newer, below 3\.0\.0/,
  );
  const old = rig([], { version: "2.0.9" });
  await assert.rejects(
    old.run(old.admission("Go."), new AbortController().signal, old.seat()),
    /claude 2\.0\.9, and jr2 needs 2\.1\.327 or newer, below 3\.0\.0/,
  );
  assert.equal(registered.length, before);
});

test("a pick whose arguments the schema refuses is refused before it runs, and is no pick: a correct pick of the same model answer runs (ADR-0027)", async () => {
  sandbox.reset(surface);
  const r = rig([
    {
      tools: [
        { name: "mcp__jr2__finish", input: {} },
        { name: "mcp__jr2__finish", input: { summary: "fixed" } },
      ],
    },
  ]);
  const ended = await r.run(r.admission("Do it."), new AbortController().signal, r.seat());
  assert.equal(ended, TURN_OVER);
  const results = r.entries().filter((e) => e.kind === "tool-result");
  assert.equal(results[0]!.denied, false, "the server refuses it, with pi's text and no frame");
  assert.equal(results[0]!.isError, true);
  assert.match(String(results[0]!.text), /^Validation failed for tool "mcp__jr2__finish"[\s\S]*summary/);
  assert.deepEqual(sandbox.delivered, [{ type: "finish", summary: "fixed" }]);
});

test("through a Conversation: a sweep in the middle of the pick that ended the Turn waits for the usage, so the Settlement carries it (ADR-0086, ADR-0024)", async () => {
  sandbox.reset(surface);
  const r = rig([{ tools: [{ name: "mcp__jr2__finish", input: { summary: "done" } }] }]);
  const conversation = new Conversation(AGENT, surface.instanceId, r.run);
  let submissionId = "";
  // The Orchestrator sends the sweep in the macrostep that ends the Turn, before the pick's receipt.
  sandbox.answerWith(() => {
    conversation.abort("pick", submissionId);
    return { moved: true, turnComplete: true, allowed: [] };
  });
  submissionId = conversation.admit(r.admission("Finish it.")).submissionId;
  await conversation.idle();
  const [settlement] = conversation.historyView().settlements;
  assert.equal(settlement!.outcome, "ended");
  assert.deepEqual(
    [settlement!.usage?.input, settlement!.usage?.output, settlement!.usage?.cacheRead, settlement!.usage?.cacheWrite],
    [1300, 250, 5000, 100],
  );
  assert.ok(settlement!.usage!.cost > 0);
});

test("through a Conversation: a failed Turn whose text names a 429, while proxy counted no failed call, carries no provider: the Sandbox's text is never its source (ADR-0087, ADR-0086)", async () => {
  sandbox.reset(surface);
  withdrawFailed = { limit: 0, other: 0 };
  try {
    const r = rig([{ fail: "API Error: 429 rate limit exceeded" }]);
    const conversation = new Conversation(AGENT, surface.instanceId, r.run);
    conversation.admit(r.admission("Fail with words."));
    await conversation.idle();
    const [settlement] = conversation.historyView().settlements;
    assert.equal(settlement!.outcome, "failed");
    assert.equal(settlement!.error?.type, "submission_failed");
    assert.match(settlement!.error?.message ?? "", /429/, "the message keeps the Turn's words");
    assert.equal(settlement!.error?.provider, undefined, "no provider: proxy counted no failed call");
  } finally {
    withdrawFailed = undefined;
  }
});

test("through a Conversation: a failed Turn whose calls proxy counted as failed carries provider, with limit from proxy's count of 429 and 529 (ADR-0087, ADR-0086)", async () => {
  for (const [failed, limit] of [
    [{ limit: 2, other: 0 }, true],
    [{ limit: 0, other: 1 }, false],
  ] as const) {
    sandbox.reset(surface);
    withdrawFailed = failed;
    try {
      // The text says nothing of a provider: only proxy's count says it.
      const r = rig([{ fail: "something went wrong" }]);
      const conversation = new Conversation(AGENT, surface.instanceId, r.run);
      conversation.admit(r.admission("Fail upstream."));
      await conversation.idle();
      const [settlement] = conversation.historyView().settlements;
      assert.equal(settlement!.outcome, "failed");
      assert.equal(settlement!.error?.type, "submission_failed");
      assert.deepEqual(settlement!.error?.provider, { limit }, JSON.stringify(failed));
      assert.equal(settlement!.usage?.input, 1300, "the Settlement still carries the Turn's Usage");
    } finally {
      withdrawFailed = undefined;
    }
  }
});

test("a withdraw that fails: the Turn says that its Usage was lost, and its Settlement carries no usage (ADR-0086, ADR-0087)", async () => {
  sandbox.reset(surface);
  withdrawRefused = true;
  try {
    const answers = [{ tools: [{ name: "mcp__jr2__finish", input: { summary: "done" } }] }];
    const direct = rig(answers);
    await direct.run(direct.admission("Finish it."), new AbortController().signal, direct.seat());
    assert.equal(direct.lost.count, 1);
    assert.equal(direct.spent.length, 0);
    assert.ok(direct.harnessLog.some((line) => line.includes("withdraw-failed")));

    sandbox.reset(surface);
    const r = rig(answers);
    const conversation = new Conversation(AGENT, surface.instanceId, r.run, undefined, { sweepWaitMs: 50 });
    conversation.admit(r.admission("Finish it."));
    await conversation.idle();
    const [settlement] = conversation.historyView().settlements;
    assert.ok(settlement);
    assert.equal("usage" in settlement, false, JSON.stringify(settlement));
  } finally {
    withdrawRefused = false;
  }
});

test("a guest harness's Turn that ends well carries no provider, even when proxy counted a failed call that claude retried (ADR-0087)", async () => {
  sandbox.reset(surface);
  withdrawFailed = { limit: 1, other: 0 };
  try {
    const r = rig([{ tools: [{ name: "mcp__jr2__finish", input: { summary: "done" } }] }]);
    const conversation = new Conversation(AGENT, surface.instanceId, r.run, undefined, { sweepWaitMs: 50 });
    conversation.admit(r.admission("Finish it."));
    await conversation.idle();
    const [settlement] = conversation.historyView().settlements;
    assert.notEqual(settlement!.outcome, "failed");
    assert.equal(settlement!.error?.provider, undefined);
  } finally {
    withdrawFailed = undefined;
  }
});

test("through a Conversation: a drain cuts a Turn that waits only on its pick's answer; the cut's Settlement carries the usage, and the token is withdrawn (ADR-0031, ADR-0086)", async () => {
  sandbox.reset(surface);
  // A pick that the workflow runs, and whose answer waits on a person (a Gate): the poll never answers.
  sandbox.answerWith((event) => ({
    moved: true,
    turnComplete: false,
    allowed: [],
    outstanding: true,
    event: event.type,
  }));
  sandbox.pollWith(() => new Promise<never>(() => {}));
  const r = rig([{ tools: [{ name: "mcp__jr2__ask_review", input: {} }] }]);
  const conversation = new Conversation(AGENT, surface.instanceId, r.run);
  conversation.admit(r.admission("Ask for a review."));
  await until(() => sandbox.polls.length > 0, "the pick's answer to be polled");
  const id = registered.at(-1)!.id;
  await conversation.drain();
  assert.ok(withdrawn.includes(id), "the cut withdrew the token");
  // The cut call is answered in the session, with the text that the next Harness would give it
  // (ADR-0031), and claude stops with no interrupt.
  await until(() => r.entries().some((e) => e.kind === "stdin-closed"), "claude to end");
  const entries = r.entries();
  assert.equal(entries.find((e) => e.kind === "tool-result")!.text, cutPickResult("mcp__jr2__ask_review"));
  assert.equal(entries.find((e) => e.kind === "batch")!.stopped, TURN_ENDED_REASON);
  assert.ok(!entries.some((e) => e.kind === "interrupt"));
  const [settlement] = conversation.historyView().settlements;
  assert.deepEqual(
    { outcome: settlement!.outcome, type: settlement!.error?.type },
    { outcome: "failed", type: "harness_restarted" },
  );
  assert.equal(settlement!.usage?.input, 1300, "the Settlement carries what the Turn spent");
  assert.equal(settlement!.usage?.output, 250);
});

test("through a Conversation: an aborted Turn settles aborted with what it spent, and its token is withdrawn before its process ends", async () => {
  sandbox.reset(surface);
  const r = rig([{ hang: true }]);
  const conversation = new Conversation(AGENT, surface.instanceId, r.run);
  conversation.admit(r.admission("Wait."));
  await until(() => r.entries().some((e) => e.kind === "hang"), "the model answer to hang");
  const id = registered.at(-1)!.id;
  conversation.abort();
  await until(() => withdrawn.includes(id), "the token to be withdrawn");
  await conversation.idle();
  const [settlement] = conversation.historyView().settlements;
  assert.equal(settlement!.outcome, "aborted");
  assert.equal(settlement!.usage?.input, 1300);
});

test("the check of claude --version is shared by the Turns of a Sandbox, and the abort of one Turn does not end it for another", async () => {
  sandbox.reset(surface);
  const r = rig([], { version: "2.1.346", versionDelayMs: 300 });
  const first = new AbortController();
  const a = claudeVersionIn(r.children, r.work, first.signal);
  const b = claudeVersionIn(r.children, r.work, new AbortController().signal);
  first.abort();
  await assert.rejects(a, /aborted/);
  assert.equal(await b, "2.1.346");
});
