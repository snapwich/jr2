// The engine seam (ADR-0027, `engine.ts`): the Turn runs through an `EngineAdapter` alone. A small
// fake adapter stands where pi stands, with no provider, no socket and no pi-agent-core: the Turn
// opens its part, gives it the run, hears its events, and settles on its last assistant message.
// The pi adapter's tests hold it to the seam's order rule of tool calls, through pi-ai's faux
// provider: no socket.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  refuseEngineInDomain,
  type Engine,
  type EngineAdapter,
  type EngineListener,
  type EngineRun,
  type EngineTool,
} from "../../src/engine/engine.ts";
import { ENGINE_ADAPTER } from "../../src/turn/engine-choice.ts";
import { piAdapter } from "../../src/pi/pi-engine.ts";
import { modelsFor } from "../../src/provider/provider.ts";
import type { HistoryMessage } from "@jr2/agent-protocol/wire";
import { openEnginePart } from "../../src/engine/transcript.ts";
import { runSubmissionFor } from "../../src/turn/turn.ts";
import { testChildren } from "../support/children.ts";

const children = testChildren({ tmp: tmpdir() });

const models = modelsFor(
  { provider: { id: "fake", api: "openai-completions", baseUrl: "http://unused.invalid", models: { m: {} } } },
  {},
);

/** The Orchestrator's surface read, answered in process: a Menu with nothing in it. */
const fetchSurface: typeof fetch = async () =>
  new Response(JSON.stringify({ instanceId: "i", runId: "r", menu: [], allowed: [] }), {
    headers: { "content-type": "application/json" },
  });

test("a Turn runs on any EngineAdapter: the part it opens, the run it gives, the events it hears", async () => {
  const opened: string[] = [];
  const runs: EngineRun[] = [];
  const adapter: EngineAdapter = {
    loop: "harness",
    open: (seat, first) => {
      opened.push(first.cwd);
      return openEnginePart(seat, "fake", first);
    },
    make: (options): Engine => {
      const listeners: EngineListener[] = [];
      const emit = async (event: Parameters<EngineListener>[0]) => {
        for (const listener of listeners) await listener(event, new AbortController().signal);
      };
      return {
        async run(run) {
          runs.push(run);
          assert.equal(await options.hooks.beforeRequest(undefined), undefined, "nothing to compact");
          await emit({ type: "message_end", message: { role: "user", content: run.prompt, timestamp: 1 } });
          const answer: AssistantMessage = {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            api: run.model.api,
            provider: run.model.provider,
            model: run.model.id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 2,
          };
          await emit({ type: "message_end", message: answer });
          await emit({ type: "step_boundary", message: answer, toolResults: [] });
        },
        steer: () => assert.fail("nothing changed, so nothing is steered"),
        abort: () => {},
        subscribe(listener) {
          listeners.push(listener);
          return () => listeners.splice(listeners.indexOf(listener), 1);
        },
      };
    },
  };
  const history: HistoryMessage[] = [];
  const printed: string[] = [];
  const turn = runSubmissionFor({
    models,
    menu: { url: "https://orchestrator.test:9443", fetch: fetchSurface },
    children,
    agentName: "coder",
    instanceId: "i",
    appendMessage: (message) => history.push(message),
    printerOut: { write: (chunk: string) => void printed.push(chunk) },
    engineAdapter: adapter,
  });
  await turn(
    { message: "go", cwd: "/w", definition: { model: "fake/m", instructions: "be brief" } },
    new AbortController().signal,
  );

  assert.deepEqual(opened, ["/w"]);
  assert.equal(runs.length, 1);
  assert.match(runs[0]!.prompt, /^go\n/);
  assert.match(runs[0]!.systemPrompt, /^be brief/);
  assert.deepEqual(history.at(-1), { role: "assistant", text: "done" });
  assert.match(printed.join(""), /\[coder\] \[i\] \[text\] done/);
});

/** One model answer of `calls` through the pi adapter and pi-ai's faux provider, then "done". Each
 * tool records its start and its end; the hooks and the seam's events record too. */
async function runOneAnswer(
  calls: Array<{ name: string; ms: number; shared?: boolean }>,
  hooks: {
    beforeToolRun?: (name: string) => { block: string } | undefined;
    /** A listener's work at a call's `tool_end`; a throw is the listener's. */
    atEnd?: (toolCallId: string) => void;
  } = {},
) {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(
      calls.map((c, i) => fauxToolCall(c.name, {}, { id: `c${i}` })),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ]);
  const seen: string[] = [];
  const running = new Set<string>();
  let most = 0;
  const tools: EngineTool[] = [...new Map(calls.map((c) => [c.name, c])).values()].map((c) => ({
    name: c.name,
    description: c.name,
    parameters: Type.Object({}),
    ...(c.shared ? { shared: true as const } : {}),
    execute: async (id) => {
      seen.push(`${id} start`);
      running.add(id);
      most = Math.max(most, running.size);
      await sleep(c.ms);
      running.delete(id);
      seen.push(`${id} end`);
      return { content: [{ type: "text", text: id }] };
    },
  }));
  const engine = piAdapter.make({
    id: "seam",
    models: registry,
    maxRetries: 0,
    hooks: {
      convertToLlm: (messages) => messages as Message[],
      beforeRequest: async () => undefined,
      beforeToolCall: ({ name }) => {
        seen.push(`asked ${name}`);
        return undefined;
      },
      beforeToolRun: ({ toolCallId, name }) => {
        seen.push(`${toolCallId} run`);
        return hooks.beforeToolRun?.(name);
      },
      endsRun: () => false,
    },
  });
  const results: string[] = [];
  let last: AssistantMessage | undefined;
  engine.subscribe((event) => {
    if (event.type === "tool_start") seen.push(`${event.toolCallId} taken`);
    if (event.type === "tool_end") {
      seen.push(`${event.toolCallId} told`);
      hooks.atEnd?.(event.toolCallId);
    }
    if (event.type === "message_end" && event.message.role === "toolResult") results.push(event.message.toolCallId);
    if (event.type === "message_end" && event.message.role === "assistant") last = event.message as AssistantMessage;
  });
  await engine.run({
    model: faux.getModel(),
    thinkingLevel: "off",
    systemPrompt: "",
    tools,
    context: [],
    prompt: "go",
  });
  return { seen, results, most, last };
}

test("the pi adapter takes up every call of a model answer, in the model's order, before any of them runs (ADR-0027)", async () => {
  const { seen } = await runOneAnswer([
    { name: "bash", ms: 10 },
    { name: "read", ms: 0, shared: true },
  ]);
  assert.deepEqual(seen.slice(0, 4), ["c0 taken", "asked bash", "c1 taken", "asked read"]);
});

test("the pi adapter runs the shared calls of one model answer at the same time, and gives the results in the model's order (ADR-0027)", async () => {
  const { seen, results, most } = await runOneAnswer([
    { name: "read", ms: 60, shared: true },
    { name: "grep", ms: 30, shared: true },
    { name: "find", ms: 0, shared: true },
  ]);
  assert.equal(most, 3, seen.join("\n"));
  assert.ok(seen.indexOf("c2 end") < seen.indexOf("c0 end"), "the last read ends first");
  assert.deepEqual(results, ["c0", "c1", "c2"]);
});

test("the pi adapter runs an exclusive call alone: [read, write, read] keeps the write between the reads (ADR-0027)", async () => {
  const { seen, most } = await runOneAnswer([
    { name: "read", ms: 40, shared: true },
    { name: "write", ms: 20 },
    { name: "grep", ms: 0, shared: true },
  ]);
  assert.equal(most, 1);
  const at = (line: string) => seen.indexOf(line);
  assert.ok(at("c0 end") < at("c1 start"), seen.join("\n"));
  assert.ok(at("c1 told") < at("c2 run"), "the write's end is told before the read after it runs");
});

test("the pi adapter runs [bash, pick] one after the other: the pick starts after the bash call ends and its end is told (ADR-0027)", async () => {
  // pi's own `parallel` alone starts the pick at once: the measured defect (`publish` before the
  // commit, Haiku 5.5, 2026-10-22).
  const { seen } = await runOneAnswer([
    { name: "bash", ms: 40 },
    { name: "mcp__jr2__publish", ms: 0 },
  ]);
  assert.deepEqual(seen.slice(4), [
    "c0 run",
    "c0 start",
    "c0 end",
    "c0 told",
    "c1 run",
    "c1 start",
    "c1 end",
    "c1 told",
  ]);
});

test("a listener that throws at the `tool_end` of a call that ran fails the run, and no later call runs (`engine.ts`)", async () => {
  const { seen, last } = await runOneAnswer(
    [
      { name: "bash", ms: 0 },
      { name: "write", ms: 0 },
    ],
    {
      atEnd: (id) => {
        if (id === "c0") throw new Error("the part failed");
      },
    },
  );
  assert.equal(seen.includes("c1 start"), false, seen.join("\n"));
  assert.equal(last?.stopReason, "error");
  assert.equal(last?.errorMessage, "the part failed");
});

test("a call that `beforeToolRun` blocks does not run, and its result is the block's text (ADR-0024)", async () => {
  const { seen } = await runOneAnswer([{ name: "bash", ms: 0 }], {
    beforeToolRun: () => ({ block: "no" }),
  });
  assert.equal(seen.includes("c0 start"), false);
  assert.ok(seen.includes("c0 told"));
});

test("the Turn blocks a second pick of one model answer: the first is the first pick the engine asked about in that answer (ADR-0024)", async () => {
  // The Turn's `beforeToolCall`, asked by a fake engine inside a run: no claim, no Menu socket. The
  // engine tells each model answer before it asks about its calls (`engine.ts`).
  const verdicts: Array<string | undefined> = [];
  const answer = (timestamp: number): AssistantMessage => ({
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "fake",
    model: "m",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp,
  });
  const adapter: EngineAdapter = {
    loop: "harness",
    open: (seat, first) => openEnginePart(seat, "fake", first),
    make: (options): Engine => {
      const listeners: EngineListener[] = [];
      const told = async (message: AssistantMessage) => {
        for (const listener of listeners)
          await listener({ type: "message_end", message }, new AbortController().signal);
      };
      const ask = (name: string) =>
        verdicts.push(options.hooks.beforeToolCall({ name, args: { n: verdicts.length } })?.block);
      return {
        async run() {
          await told(answer(1));
          ask("bash");
          ask("mcp__jr2__run_tests");
          ask("mcp__jr2__finish");
          ask("read");
          await told(answer(2));
          ask("mcp__jr2__finish");
        },
        steer: () => {},
        abort: () => {},
        subscribe(listener) {
          listeners.push(listener);
          return () => listeners.splice(listeners.indexOf(listener), 1);
        },
      };
    },
  };
  const turn = runSubmissionFor({
    models,
    menu: { url: "https://orchestrator.test:9443", fetch: fetchSurface },
    children,
    agentName: "coder",
    instanceId: "i",
    appendMessage: () => {},
    printerOut: { write: () => {} },
    engineAdapter: adapter,
  });
  await turn(
    { message: "go", cwd: "/w", definition: { model: "fake/m", instructions: "be brief" } },
    new AbortController().signal,
  );
  assert.deepEqual(verdicts, [
    undefined,
    undefined,
    "This pick did not run: you sent it before you read the answer to `mcp__jr2__run_tests`.",
    undefined,
    undefined,
  ]);
});

// ADR-0076: every Agent of a Sandbox shares one domain, so an engine that runs its loop in a
// process of the domain could be driven by another Agent's code (its stdin, its environ). jr2
// refuses such an adapter; pi runs its loop in the Harness process.
test("an adapter whose engine runs in the domain is refused; pi's runs in the Harness process", () => {
  assert.equal(ENGINE_ADAPTER.loop, "harness");
  assert.equal(piAdapter.loop, "harness");
  const inDomain: EngineAdapter = { ...piAdapter, loop: "domain" };
  assert.throws(() => refuseEngineInDomain(inDomain), /runs its engine in the Sandbox.*ADR-0076/);
  assert.throws(() => refuseEngineInDomain({ ...piAdapter, loop: undefined } as unknown as EngineAdapter), /ADR-0076/);
  assert.equal(refuseEngineInDomain(piAdapter), piAdapter);
});

test("the Turn bounds every tool's result: an MCP result of 1 MiB reaches the engine cut at 128 KiB, with jr2's mark", async () => {
  const { RESULT_CUT_MARK, TOOL_RESULT_TEXT_BYTES } = await import("../../src/engine/tool-result-bound.ts");
  let read: string | undefined;
  const adapter: EngineAdapter = {
    loop: "harness",
    open: (seat, first) => openEnginePart(seat, "fake", first),
    make: (options): Engine => {
      const listeners: EngineListener[] = [];
      const emit = async (event: Parameters<EngineListener>[0]) => {
        for (const listener of listeners) await listener(event, new AbortController().signal);
      };
      return {
        async run(run) {
          await options.hooks.beforeRequest(undefined);
          const answer: AssistantMessage = {
            role: "assistant",
            content: [{ type: "toolCall", id: "c1", name: "mcp__big__dump", arguments: {} }],
            api: run.model.api,
            provider: run.model.provider,
            model: run.model.id,
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 2,
          };
          await emit({ type: "message_end", message: answer });
          const dump = run.tools.find((t) => t.name === "mcp__big__dump");
          assert.ok(dump, "the MCP tool is offered");
          const result = await dump.execute("c1", {} as never);
          const first = result.content[0];
          assert.ok(first?.type === "text");
          read = first.text;
        },
        steer: () => {},
        abort: () => {},
        subscribe(listener) {
          listeners.push(listener);
          return () => listeners.splice(listeners.indexOf(listener), 1);
        },
      };
    },
  };
  let recorded: Awaited<ReturnType<import("../../src/mcp/mcp.ts").McpConversation["tools"]>> | undefined;
  const turn = runSubmissionFor({
    models,
    menu: { url: "https://orchestrator.test:9443", fetch: fetchSurface },
    children,
    mcp: {
      servers: { mcp: { big: { command: "big-server", args: [], timeoutMs: 1000 } } },
      conversation: {
        tools: async () =>
          (recorded ??= [
            {
              name: "mcp__big__dump",
              server: "big",
              tool: "dump",
              description: "d",
              inputSchema: { type: "object", properties: {} },
            },
          ]),
        // A server's result that no bound of the MCP path cut.
        call: async () => ({ text: "z".repeat(1024 * 1024), isError: false }),
        end: async () => {},
      },
    },
    agentName: "coder",
    instanceId: "i",
    appendMessage: () => {},
    printerOut: { write: () => {} },
    engineAdapter: adapter,
  });
  await turn(
    {
      message: "go",
      cwd: "/w",
      definition: { model: "fake/m", instructions: "be brief", mcp: [{ server: "big" }] },
    },
    new AbortController().signal,
  );
  assert.ok(read !== undefined, "the engine ran the call");
  assert.ok(Buffer.byteLength(read) <= TOOL_RESULT_TEXT_BYTES, `${Buffer.byteLength(read)} bytes`);
  assert.ok(read.endsWith(RESULT_CUT_MARK));
});
