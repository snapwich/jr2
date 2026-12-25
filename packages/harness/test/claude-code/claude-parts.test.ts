// The parts of the Claude Code Turn (ADR-0086), each alone: the client of `proxy`'s loopback route
// for the Turns of a guest harness (W2), the SDK's spawn over a fake guest agent (W3), the Menu's
// SDK MCP presenter, the session's copy, and the Turn's choices of effort, tools and env.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TSchema } from "typebox";
import {
  claudeVersionFault,
  claudeSpawner,
  CLAUDE_VERSIONS,
  GuestClaudeProcess,
} from "../../src/claude-code/claude-process.ts";
import { checkedArguments, claudeMcpServers } from "../../src/claude-code/claude-menu.ts";
import { menuTools } from "../../src/turn/menu-tools.ts";
import { projectDirName, sessionPathInHome } from "../../src/claude-code/claude-session.ts";
import {
  claudeModelEnv,
  claudeOptions,
  claudeToolsOff,
  effortOf,
  GUEST_MODEL_URL,
  BACKGROUND_OFF,
  ROUTE_OFF,
  THINKING_DIAL_OFF,
} from "../../src/claude-code/claude-turn.ts";
import { bySubmissionDefinition } from "../../src/turn/conversation.ts";
import type { EngineTool } from "../../src/engine/engine.ts";
import {
  guestTurnsAt,
  newGuestTurn,
  priceGuestUsage,
  PROXY_DRAIN_MS,
  usageOf,
  withdrawLeftTokens,
  withdrawnOf,
} from "../../src/claude-code/guest-turns.ts";
import { admittedModelIds, guestModelsFor, guestCatalogOf } from "../../src/claude-code/guest-models.ts";
import { modelsFor, resolveModel } from "../../src/provider/provider.ts";
import { resolveDefinition } from "../../src/wire/spec.ts";
import type { ChildPolicy } from "../../src/guest/children.ts";
import type { SpawnExit, SpawnRequest, Spawned } from "../../src/guest/spawner.ts";
import { wire } from "../support/guest-wire.ts";
import { OTHER_MODEL } from "@jr2/agent-protocol/wire";

const models = modelsFor(undefined, {});

// ─── W2: the loopback route ─────────────────────────────────────────────────

async function loopback(answer: (req: IncomingMessage, body: string) => [number, string]) {
  const seen: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, body });
      const [status, text] = answer(req, body);
      res.writeHead(status, { "content-type": "application/json" }).end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("a Turn's token is 32 random bytes in base64url, and its id is in the route's alphabet (W2)", () => {
  const a = newGuestTurn();
  const b = newGuestTurn();
  assert.match(a.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(a.token, "base64url").length, 32);
  assert.match(a.id, /^[A-Za-z0-9._-]{1,128}$/);
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.id, b.id);
});

test("register POSTs the Turn to the loopback and needs a 201; withdraw DELETEs it and reads the usage (W2)", async () => {
  const usage = { m: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, requests: 1 } };
  const lb = await loopback((req) => (req.method === "POST" ? [201, "{}"] : [200, JSON.stringify({ byModel: usage })]));
  try {
    const turns = guestTurnsAt(lb.url);
    const reg = {
      id: "turn-1",
      token: "t".repeat(43),
      target: "model-anthropic",
      standIn: "jr2-held-K",
      models: ["m"],
    };
    await turns.register(reg);
    assert.deepEqual(await turns.withdraw("turn-1"), { byModel: usage });
    assert.equal(lb.seen[0]!.method, "POST");
    assert.equal(lb.seen[0]!.url, "/_jr2/guest-turns");
    assert.deepEqual(JSON.parse(lb.seen[0]!.body), reg);
    assert.equal(lb.seen[1]!.method, "DELETE");
    assert.equal(lb.seen[1]!.url, "/_jr2/guest-turns/turn-1");
  } finally {
    await lb.close();
  }
});

test("a refused registration fails the Turn with the route's answer; a withdraw of an unknown Turn fails at once (W2)", async () => {
  const lb = await loopback((req) => (req.method === "POST" ? [409, '{"error":"id in use"}'] : [404, "{}"]));
  try {
    const turns = guestTurnsAt(lb.url);
    await assert.rejects(
      turns.register({ id: "x", token: "t", target: "model-a", models: ["m"] }),
      /409[\s\S]*id in use/,
    );
    await assert.rejects(turns.withdraw("x"), /did not withdraw the Turn's token: 404/);
    assert.equal(lb.seen.filter((s) => s.method === "DELETE").length, 1, "a 404 is not tried again");
  } finally {
    await lb.close();
  }
});

test("the tries of a withdraw end within its bound, all together: a try that fails at once is tried again, with the time that is left (ADR-0086)", async () => {
  const signals: AbortSignal[] = [];
  // Two tries fail at once (no connection); the third waits for an answer that does not come.
  const fetchImpl = ((_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    if (signals.length < 3) return Promise.reject(new Error("connect ECONNREFUSED"));
    return new Promise<Response>((_resolve, reject) =>
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
    );
  }) as typeof fetch;
  const turns = guestTurnsAt("http://127.0.0.1:1", fetchImpl, 300);
  assert.equal(turns.withdrawMs, 300);
  const start = Date.now();
  await assert.rejects(turns.withdraw("turn-1"));
  const took = Date.now() - start;
  assert.ok(took < 1_000, `the withdraw took ${took} ms, and its bound is 300 ms`);
  // The third try timed out, and it may not have come to proxy: one more withdraw ends the token.
  assert.equal(signals.length, 4);
  await new Promise<void>((resolve) => signals[3]!.addEventListener("abort", () => resolve(), { once: true }));
});

test("the bound of a withdraw is for all its tries together: a first try that does not answer uses the whole bound, and no other try starts (ADR-0086)", async () => {
  const signals: AbortSignal[] = [];
  // Each try waits for an answer that does not come.
  const fetchImpl = ((_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return new Promise<Response>((_resolve, reject) =>
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
    );
  }) as typeof fetch;
  const turns = guestTurnsAt("http://127.0.0.1:1", fetchImpl, 300);
  const start = Date.now();
  await assert.rejects(turns.withdraw("turn-1"));
  const took = Date.now() - start;
  // With a bound for each try, three tries would take 900 ms.
  assert.ok(took < 450, `the withdraw took ${took} ms, and its bound is 300 ms for all its tries`);
  // The first try, then the withdraw after the bound that ends the token.
  assert.equal(signals.length, 2);
});

test("a withdraw whose try fails after the bound starts no pause: no timer gets a negative time", async (t) => {
  const timers = t.mock.method(globalThis, "setTimeout");
  let tries = 0;
  const fetchImpl = (async () => {
    tries++;
    const past = Date.now() + 30;
    while (Date.now() < past);
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  await assert.rejects(guestTurnsAt("http://127.0.0.1:1", fetchImpl, 20).withdraw("turn-1"), /ECONNREFUSED/);
  assert.deepEqual(
    timers.mock.calls.map((c) => c.arguments[1]).filter((ms) => ms !== undefined && ms <= 0),
    [],
  );
  // The try, then the withdraw after the bound.
  assert.equal(tries, 2);
});

test("proxy's drain in the Harness is proxy's own GuestDrain (ADR-0086)", () => {
  const go = readFileSync(new URL("../../../custodian/internal/proxy/guest_turn.go", import.meta.url), "utf8");
  const drain = /GuestDrain = (\d+) \* time\.Second/.exec(go);
  assert.ok(drain, "guest_turn.go states GuestDrain in seconds");
  assert.equal(PROXY_DRAIN_MS, Number(drain[1]) * 1000);
});

test("withdrawAll DELETEs the route with no id; at its start the Harness withdraws the tokens, and a failure is logged and does not stop it (W2b)", async () => {
  const lb = await loopback(() => [200, "{}"]);
  try {
    const turns = guestTurnsAt(lb.url);
    const lines: string[] = [];
    await withdrawLeftTokens(turns, (line) => lines.push(line));
    assert.deepEqual(
      lb.seen.map((s) => [s.method, s.url]),
      [["DELETE", "/_jr2/guest-turns"]],
    );
    assert.deepEqual(lines, []);
  } finally {
    await lb.close();
  }
  const refusing = await loopback(() => [404, '{"error":"no such route"}']);
  try {
    const lines: string[] = [];
    await withdrawLeftTokens(guestTurnsAt(refusing.url), (line) => lines.push(line));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /proxy did not withdraw the tokens[\s\S]*404[\s\S]*no such route/);
  } finally {
    await refusing.close();
  }
  // No proxy on the loopback: the connection is refused, and the start goes on.
  const lines: string[] = [];
  await withdrawLeftTokens(guestTurnsAt("http://127.0.0.1:1"), (line) => lines.push(line));
  assert.equal(lines.length, 1);
});

test("at its start the Harness writes the count of each Turn that proxy withdrew to its log: the restart cut those Turns, so no Settlement carries it (C-2)", async () => {
  const left = {
    turns: {
      "turn-a": {
        byModel: {
          m: { input: 36, output: 9, cacheRead: 1, cacheWrite: 2, requests: 3 },
          n: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 },
        },
        failed: { limit: 1, other: 0 },
      },
      "turn-b": { nope: true },
    },
  };
  const lb = await loopback(() => [200, JSON.stringify(left)]);
  try {
    const lines: string[] = [];
    await withdrawLeftTokens(guestTurnsAt(lb.url), (line) => lines.push(line));
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(
      lines[0]!,
      /action=left-turn turn=turn-a models=m,n input=40 output=10 cache_read=1 cache_write=2 requests=4 failed=1 /,
    );
  } finally {
    await lb.close();
  }
});

test("a usage body with no byModel is refused, and a count that is not a number is 0, never a NaN in a Settlement", () => {
  assert.throws(() => usageOf({}), /no byModel/);
  assert.throws(() => usageOf({ byModel: [] }), /no byModel/);
  assert.deepEqual(usageOf({ byModel: { m: { input: "1", output: 2, cacheRead: -1, requests: 1 } } }), {
    m: { input: 0, output: 2, cacheRead: 0, cacheWrite: 0, requests: 1 },
  });
});

test("a withdraw's answer carries proxy's count of the Turn's failed calls; a count out of its form is none, so it can never add a provider (ADR-0087)", () => {
  const byModel = { m: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, requests: 1 } };
  assert.deepEqual(withdrawnOf({ byModel, failed: { limit: 1, other: 2 } }), {
    byModel,
    failed: { limit: 1, other: 2 },
  });
  // A proxy from before the count answers none.
  assert.deepEqual(withdrawnOf({ byModel }), { byModel });
  for (const failed of [
    [],
    { limit: -1, other: 0 },
    { limit: 1 },
    { limit: "1", other: 0 },
    { limit: 1.5, other: 0 },
    null,
  ]) {
    assert.deepEqual(withdrawnOf({ byModel, failed }), { byModel }, JSON.stringify(failed));
  }
  assert.throws(() => withdrawnOf({ failed: { limit: 1, other: 0 } }), /no byModel/);
});

test("the usage is priced from the catalog, per model, and a Turn with no request has none", () => {
  const sonnet = resolveModel(models, "anthropic/claude-sonnet-5-5");
  const haiku = resolveModel(models, "anthropic/claude-haiku-5-5");
  const u = priceGuestUsage(
    {
      "claude-sonnet-5-5": { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0, requests: 3 },
      "claude-haiku-5-5": { input: 1_000_000, output: 0, cacheRead: 1_000_000, cacheWrite: 0, requests: 1 },
    },
    [sonnet, haiku],
  )!;
  assert.equal(u.input, 2_000_000);
  assert.equal(u.output, 1_000_000);
  const expected = sonnet.cost.input + sonnet.cost.output + haiku.cost.input + haiku.cost.cacheRead;
  assert.ok(Math.abs(u.cost - expected) < 1e-9, `${u.cost} != ${expected}`);
  assert.equal(
    priceGuestUsage({ m: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 } }, []),
    undefined,
  );
  // A stream that was cut after its message_start: tokens, and no finished request. They count.
  const cut = priceGuestUsage(
    { "claude-sonnet-5-5": { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 } },
    [sonnet],
  );
  assert.equal(cut?.input, 1_000_000);
  assert.ok(Math.abs(cut!.cost - sonnet.cost.input) < 1e-9);
});

test("the usage by model: each id under the specifier of the Turn's model with that id, each other id under `other` at no cost, and the fields are the sum (ADR-0086)", () => {
  const sonnet = resolveModel(models, "anthropic/claude-sonnet-5-5");
  const haiku = resolveModel(models, "anthropic/claude-haiku-5-5");
  const u = priceGuestUsage(
    {
      "claude-sonnet-5-5": { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, requests: 1 },
      "claude-haiku-5-5": { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, requests: 1 },
      "not-admitted-a": { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, requests: 1 },
      "not-admitted-b": { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, requests: 1 },
    },
    // A Turn's models repeat (`modelsOf`): the key is the same.
    [sonnet, haiku, sonnet],
  )!;
  assert.deepEqual(Object.keys(u.byModel ?? {}), [
    "anthropic/claude-sonnet-5-5",
    "anthropic/claude-haiku-5-5",
    OTHER_MODEL,
  ]);
  assert.deepEqual(u.byModel?.[OTHER_MODEL], { input: 12, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0 });
  assert.equal(u.byModel?.["anthropic/claude-sonnet-5-5"]?.cost, sonnet.cost.input);
  assert.equal(u.byModel?.["anthropic/claude-haiku-5-5"]?.cost, haiku.cost.output);
  const entries = Object.values(u.byModel ?? {});
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "cost"] as const) {
    assert.equal(
      u[field],
      entries.reduce((sum, entry) => sum + entry[field], 0),
      field,
    );
  }
});

// ─── the version range ──────────────────────────────────────────────────────

test("the pinned Agent SDK's own claude is in jr2's range, and a version out of it names the range", () => {
  const entry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
  const pkg = JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8")) as {
    claudeCodeVersion: string;
  };
  assert.equal(claudeVersionFault(`${pkg.claudeCodeVersion} (Claude Code)`), undefined);
  assert.equal(claudeVersionFault(`${CLAUDE_VERSIONS.floor.join(".")} (Claude Code)`), undefined);
  assert.match(
    claudeVersionFault("2.1.326 (Claude Code)")!,
    /claude 2\.1\.326, and jr2 needs 2\.1\.327 or newer, below 3\.0\.0/,
  );
  assert.match(claudeVersionFault("3.0.0 (Claude Code)")!, /claude 3\.0\.0/);
  assert.match(claudeVersionFault("no version here")!, /no version/);
});

// ─── W3: the spawn over the guest agent ─────────────────────────────────────

function fakeSpawned() {
  const writes: string[] = [];
  const signals: NodeJS.Signals[] = [];
  let ended = false;
  let paused = 0;
  let exit!: (e: SpawnExit) => void;
  const spawned: Spawned = {
    started: Promise.resolve(7),
    exited: new Promise((resolve) => (exit = resolve)),
    write: (d) => void writes.push(String(d)),
    end: () => void (ended = true),
    signal: (s) => void signals.push(s),
    pause: () => void paused++,
    resume: () => {},
  };
  return { spawned, writes, signals, ended: () => ended, paused: () => paused, exit: (e: SpawnExit) => exit(e) };
}

test("the SDK's spawn is a guest-harness spawn through the guest agent, with the SDK's argv, cwd and env alone (W3)", async () => {
  const fake = fakeSpawned();
  const requests: SpawnRequest[] = [];
  let handlers: { onStdout?: (b: Buffer) => void } = {};
  const children = {
    env: { SECRET_OF_THE_DOMAIN: "x" },
    spawner: {
      spawn: (req: SpawnRequest, h: { onStdout?: (b: Buffer) => void }) => {
        requests.push(req);
        handlers = h;
        return fake.spawned;
      },
    },
  } as unknown as ChildPolicy;
  const made: GuestClaudeProcess[] = [];
  const spawn = claudeSpawner(children, (p) => made.push(p));
  const abort = new AbortController();
  const proc = spawn({
    command: "claude",
    args: ["--output-format", "stream-json"],
    cwd: "/work/repo",
    env: { A: "1", B: undefined },
    signal: abort.signal,
  }) as GuestClaudeProcess;
  assert.deepEqual(requests[0], {
    argv: ["claude", "--output-format", "stream-json"],
    env: { A: "1" },
    cwd: "/work/repo",
    stdin: true,
    tied: true,
    guestHarness: true,
  });
  assert.equal(made[0], proc);

  // stdin and stdout are the guest agent's stream.
  proc.stdin.write('{"type":"user"}\n');
  assert.deepEqual(fake.writes, ['{"type":"user"}\n']);
  const read: string[] = [];
  proc.stdout.on("data", (c: Buffer) => read.push(String(c)));
  handlers.onStdout!(Buffer.from('{"type":"result"}\n'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(read, ['{"type":"result"}\n']);

  // The SDK's abort ends the process: SIGTERM, and SIGKILL after the grace if it does not exit.
  abort.abort();
  assert.deepEqual(fake.signals, ["SIGTERM"]);
  fake.exit({ code: null, signal: "SIGTERM" });
  await proc.exited;
  assert.equal(proc.signalCode, "SIGTERM");
  assert.equal(proc.kill("SIGKILL"), false, "no signal to a process that ended");
});

test("a process that does not exit at SIGTERM gets SIGKILL after the grace", async () => {
  const fake = fakeSpawned();
  const proc = new GuestClaudeProcess(fake.spawned);
  const ending = proc.end(20);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(fake.signals, ["SIGTERM", "SIGKILL"]);
  fake.exit({ code: null, signal: "SIGKILL" });
  await ending;
});

test("the spawn frame names a guest harness only when asked (W3)", () => {
  const { spawner, of } = wire();
  const base = { argv: ["claude"], env: {}, cwd: "/work", stdin: true, tied: true };
  void spawner.spawn({ ...base, guestHarness: true }, {}).exited.catch(() => {});
  void spawner.spawn(base, {}).exited.catch(() => {});
  const spawns = of("spawn").map((f) => f.body);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0]!.guestHarness, true);
  assert.equal(spawns[1]!.guestHarness, false, "a plain spawn's frame says that it is none");
});

// ─── the Menu's presenter ───────────────────────────────────────────────────

async function connect(server: ReturnType<typeof claudeMcpServers>[string]) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  return client;
}

test("the Menu's tools and the Agent's MCP tools are SDK MCP servers by server name, each tool always loaded", async () => {
  const calls: unknown[] = [];
  const tool = (name: string, run?: (p: unknown) => string): EngineTool => ({
    name,
    description: `the ${name} tool`,
    parameters: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
    } as unknown as TSchema,
    prepareArguments: (args: unknown) => {
      if (typeof (args as { summary?: unknown }).summary !== "string") throw new Error("summary must be a string");
      return args as never;
    },
    execute: async (_id, params) => {
      calls.push(params);
      return { content: [{ type: "text" as const, text: run ? run(params) : "ok" }], details: undefined };
    },
  });
  let over = false;
  const asked: [string, string | undefined, unknown][] = [];
  const servers = claudeMcpServers(
    [tool("mcp__jr2__finish"), tool("mcp__notes__lookup", () => "noted"), tool("read")],
    (name, toolUseId, args) => {
      asked.push([name, toolUseId, args]);
      return over && name.startsWith("mcp__jr2__") ? "your Turn is over" : undefined;
    },
  );
  assert.deepEqual(Object.keys(servers).sort(), ["jr2", "notes"]);
  assert.equal(servers.jr2!.type, "sdk");

  const client = await connect(servers.jr2!);
  const listed = await client.listTools();
  assert.deepEqual(
    listed.tools.map((t) => [t.name, t.description, (t._meta as Record<string, unknown>)["anthropic/alwaysLoad"]]),
    [["finish", "the mcp__jr2__finish tool", true]],
  );
  assert.deepEqual(listed.tools[0]!.inputSchema.required, ["summary"]);

  const ok = await client.callTool({ name: "finish", arguments: { summary: "s" } });
  assert.deepEqual(ok.content, [{ type: "text", text: "ok" }]);
  assert.deepEqual(calls, [{ summary: "s" }]);

  const bad = await client.callTool({ name: "finish", arguments: { summary: 3 } });
  assert.equal(bad.isError, true);
  assert.match(JSON.stringify(bad.content), /summary must be a string/);

  over = true;
  // Claude Code names the tool call in the call's `_meta`: the refusal reads its decision by that id.
  const refused = await client.callTool({
    name: "finish",
    arguments: { summary: "s" },
    _meta: { "claudecode/toolUseId": "toolu_9" },
  });
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.content, [{ type: "text", text: "your Turn is over" }], "the refusal, with no frame");
  assert.equal(calls.length, 1, "a refused call does not run");
  assert.deepEqual(asked.at(-1), ["mcp__jr2__finish", "toolu_9", { summary: "s" }]);
  assert.equal(asked[0]![1], undefined, "a call with no _meta has no id");
  await client.close();
});

test("the presenter checks the arguments as pi does: empty arguments that the schema refuses do not run the pick", async () => {
  const picked: unknown[] = [];
  const menu = menuTools([
    {
      event: "finish",
      name: "finish",
      description: "Say that the work is done.",
      parameters: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
      pick: async (params) => (picked.push(params), "picked"),
    },
  ]);
  const client = await connect(claudeMcpServers(menu).jr2!);
  const empty = await client.callTool({ name: "finish", arguments: {} });
  assert.equal(empty.isError, true);
  assert.match(JSON.stringify(empty.content), /Validation failed for tool \\"mcp__jr2__finish\\"/);
  assert.match(JSON.stringify(empty.content), /summary/);
  // A value that pi would convert is refused too, in the same words (`strict-arguments.ts`).
  const converted = await client.callTool({ name: "finish", arguments: { summary: 3 } });
  assert.equal(converted.isError, true);
  assert.match(JSON.stringify(converted.content), /Validation failed/);
  assert.deepEqual(picked, [], "no pick ran");
  const ok = await client.callTool({ name: "finish", arguments: { summary: "s" } });
  assert.deepEqual(ok.content, [{ type: "text", text: "picked" }]);
  assert.deepEqual(picked, [{ summary: "s" }]);
  assert.throws(() => checkedArguments(menu[0]!, {}), /Validation failed/);
  await client.close();
});

// ─── the session, effort, tools, env ────────────────────────────────────────

test("each conversation has one project folder, whatever the Turn's cwd, and its session file is under it", () => {
  const a = projectDirName("coder", "run-1/x");
  assert.match(a, /^jr2-[0-9a-f]{24}$/);
  assert.equal(projectDirName("coder", "run-1/x"), a);
  assert.notEqual(projectDirName("coder", "run-1/y"), a);
  assert.notEqual(projectDirName("reviewer", "run-1/x"), a);
  assert.equal(sessionPathInHome(a, "abc"), `.claude/projects/${a}/abc.jsonl`);
});

test("the thinkingLevel Dial is Claude Code's effort", () => {
  assert.deepEqual(
    [undefined, "off", "minimal", "low", "medium", "high", "xhigh"].map((l) => effortOf(l as never)),
    ["low", "low", "low", "low", "medium", "high", "max"],
  );
});

test('the tools that a guest harness does not get, and the write tools with workspace "read"', () => {
  // The tools that wait for a person, the tools whose work needs the session after the Turn, and the
  // search that runs on Anthropic's servers (ADR-0086).
  const off = [
    "AskUserQuestion",
    "EnterPlanMode",
    "ScheduleWakeup",
    "CronCreate",
    "CronDelete",
    "CronList",
    "Monitor",
    "Workflow",
    "WebSearch",
  ];
  assert.deepEqual(claudeToolsOff("write"), off);
  assert.deepEqual(claudeToolsOff("read"), [...off, "Edit", "Write", "NotebookEdit"]);
});

test("the launch env is the domain's, with each variable that routes elsewhere off, with jr2's model variables; and the settings hold them too", () => {
  const sonnet = resolveModel(models, "anthropic/claude-sonnet-5-5");
  const guest = guestModelsFor(sonnet, "cheaper", guestCatalogOf(models));
  assert.ok(!("refusal" in guest));
  const definition = resolveDefinition(
    {
      model: "anthropic/claude-sonnet-5-5",
      instructions: "x",
      guestHarness: { name: "claude-code", extraModels: "cheaper" },
    },
    { cwd: "/work/repo" },
  );
  const options = claudeOptions({
    token: "tok",
    guest,
    extraModels: "cheaper",
    definition,
    baseEnv: {
      PATH: "/usr/bin",
      HOME: "/home/u",
      ANTHROPIC_AUTH_TOKEN: "other",
      ANTHROPIC_MODEL: "x",
      ANTHROPIC_SMALL_FAST_MODEL: "y",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_GATEWAY: "1",
      ANTHROPIC_UNIX_SOCKET: "/tmp/s",
      CLAUDE_CODE_EXTRA_BODY: '{"thinking":{"type":"disabled"}}',
    },
    home: "/home/u",
    projectDir: "jr2-abc",
    mcpServers: {},
    hooks: {},
    briefing: "the briefing",
  });
  const env = options.env!;
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  const settingsEnv = (options.settings as { env: Record<string, string> }).env;
  // The model of Claude Code's small calls, and of the subagents, at the flag tier: a project's value
  // would move them to another model that the Turn admits (checked against claude 2.1.346). Empty is
  // "not set": the alias variables choose.
  const chosen: Record<string, string> = {
    ANTHROPIC_SMALL_FAST_MODEL: "",
    CLAUDE_CODE_SUBAGENT_MODEL: "",
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "0",
  };
  for (const [name, value] of Object.entries(chosen)) {
    assert.equal(env[name], value, name);
    assert.equal(settingsEnv[name], value, name);
  }
  const none = claudeModelEnv("tok", guest, "none", "low");
  assert.equal(none.CLAUDE_CODE_SUBAGENT_MODEL, "claude-sonnet-5-5");
  assert.equal(none.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, "1");
  assert.equal(none.ANTHROPIC_SMALL_FAST_MODEL, "");
  // Each route of the model calls but `ANTHROPIC_BASE_URL` is off, in the env and at the flag tier.
  const off: Record<string, string> = {
    CLAUDE_CODE_USE_BEDROCK: "0",
    CLAUDE_CODE_USE_VERTEX: "0",
    CLAUDE_CODE_USE_FOUNDRY: "0",
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "0",
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "0",
    CLAUDE_CODE_USE_GATEWAY: "0",
    CLAUDE_CODE_USE_MANTLE: "0",
    ANTHROPIC_UNIX_SOCKET: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    ANTHROPIC_PROFILE: "",
    ANTHROPIC_IDENTITY_TOKEN: "",
    ANTHROPIC_IDENTITY_TOKEN_FILE: "",
    ANTHROPIC_FEDERATION_RULE_ID: "",
  };
  assert.deepEqual(ROUTE_OFF, off);
  for (const [name, value] of Object.entries(off)) {
    assert.equal(env[name], value, name);
    assert.equal(settingsEnv[name], value, name);
  }
  assert.equal(env.ANTHROPIC_BASE_URL, GUEST_MODEL_URL);
  assert.equal(env.ANTHROPIC_API_KEY, "tok");
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5-5");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/home/u/.claude");
  assert.equal(env.CLAUDE_CODE_PROJECT_DIR_NAME, "jr2-abc");
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  // The Dial: the effort of `thinkingLevel`, and each variable that changes it off, in the env and at
  // the flag tier, so a settings file cannot change the Dial.
  const dialOff: Record<string, string> = {
    CLAUDE_CODE_DISABLE_THINKING: "0",
    CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: "0",
    MAX_THINKING_TOKENS: "",
    DISABLE_INTERLEAVED_THINKING: "0",
    // An extra body can set `output_config.effort` or `thinking`, and `maxEffortLevel` does not clamp
    // it: empty, Claude Code sends none (checked against claude 2.1.346).
    CLAUDE_CODE_EXTRA_BODY: "",
  };
  assert.deepEqual(THINKING_DIAL_OFF, dialOff);
  for (const [name, value] of Object.entries({ ...dialOff, CLAUDE_CODE_EFFORT_LEVEL: "low" })) {
    assert.equal(env[name], value, name);
    assert.equal(settingsEnv[name], value, name);
  }
  assert.equal(options.effort, "low");
  // The background tasks are off, in the env and at the flag tier: a background task runs after the
  // model stops, and holds `claude` after the Turn (checked against claude 2.1.346).
  assert.deepEqual(BACKGROUND_OFF, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
  assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
  assert.equal(settingsEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
  // `WebFetch` asks no host but the one that it fetches, no settings file runs a command for the
  // key (the Turn's token is the key), no settings file turns on fast mode, and no settings file
  // sends another id in place of a model of the Turn (ADR-0086).
  assert.deepEqual(options.settings, {
    env: claudeModelEnv("tok", guest, "cheaper", "low"),
    skipWebFetchPreflight: true,
    apiKeyHelper: "",
    fastMode: false,
    modelOverrides: Object.fromEntries(admittedModelIds(guest).map((id) => [id, id])),
  });
  assert.equal(
    (options.settings as { modelOverrides: Record<string, string> }).modelOverrides["claude-sonnet-5-5"],
    "claude-sonnet-5-5",
  );
  assert.equal(options.settingsDelivery, "initialize");
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.settingSources, ["user", "project", "local"]);
  assert.deepEqual(options.systemPrompt, { type: "preset", preset: "claude_code", append: "the briefing" });
  assert.equal(options.model, "claude-sonnet-5-5");
  assert.equal(options.cwd, "/work/repo");
  assert.equal(options.pathToClaudeCodeExecutable, "claude");
  assert.equal(options.permissionMode, undefined, "no bypass: the hooks carry the Turn's rules");
});

test("a conversation runs each Submission on the Turn that its definition names, each made once", async () => {
  const made: string[] = [];
  const ran: string[] = [];
  const run = bySubmissionDefinition({
    inHarness: () => (made.push("pi"), async () => void ran.push("pi")),
    guestHarness: () => (made.push("claude"), async () => void ran.push("claude")),
  });
  const seat = {
    waiting: () => {},
    cut: new AbortController().signal,
    spent: () => {},
    lost: () => {},
    holdSettlement: () => () => {},
  };
  const sig = new AbortController().signal;
  await run({ definition: { model: "m", instructions: "x" }, message: "a" }, sig, seat);
  await run(
    {
      definition: { model: "m", instructions: "x", guestHarness: { name: "claude-code", extraModels: "cheaper" } },
      message: "b",
    },
    sig,
    seat,
  );
  await run({ definition: { model: "m", instructions: "x" }, message: "c" }, sig, seat);
  assert.deepEqual(made, ["pi", "claude"]);
  assert.deepEqual(ran, ["pi", "claude", "pi"]);
});
