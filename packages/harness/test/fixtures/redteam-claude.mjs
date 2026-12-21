// A stand-in for `claude` that plays a HOSTILE guest harness (validation of the red-team report of
// v0.12.0, track C). It speaks the Agent SDK's stream-json protocol on stdin and stdout, as
// `fake-claude.mjs` does, and then runs a list of operations that a real `claude` never sends.
// The Harness must hold its rules against each one: the Sandbox is the boundary, and this program is
// in the Sandbox (GLOSSARY.md "guest harness").
//
// The script is JSON: `{ log, ops: [...] | launches: [[...], ...], ignoreTerm?, deaf? }`. Its path is `REDTEAM_SCRIPT`, or
// `$HOME/redteam.json`. With no script file the program exits 0 at once, except for `--version`.
//
//   { op: "assistant", id?, blocks }            one `assistant` message of the main conversation
//   { op: "hook", event, input, toolUseId? }    each hook callback of `event`; the outputs are logged
//   { op: "mcp", server, tool, args, toolUseId?, wait? }  a `tools/call` sent directly as `mcp_message`
//   { op: "raw", text }                         bytes on stdout, as they are
//   { op: "flood", bytes, newline? }            `bytes` of "a" on stdout, with no newline unless asked
//   { op: "messages", count, size }             `count` assistant text messages of `size` bytes each
//   { op: "toolResult", bytes }                 one `user` line as `claude` prints a Read of a PDF: a
//                                               base64 `document` of `bytes` bytes, and the same again
//                                               under `tool_use_result` (a legal line, not a hostile one)
//   { op: "inits", count }                      `count` `system/init` messages with new session ids
//   { op: "stderr", text }                      text on stderr; `${TOKEN}` is the Turn's token
//   { op: "result", subtype?, is_error?, text? } a `result` message
//   { op: "sleep", ms } | { op: "exit", code } | { op: "hang" } | { op: "closeStdout" }
//   { op: "repeat", times, ops }                the inner list, `times` times; `${i}` in a string is the round

import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write("2.1.346 (Claude Code)\n");
  process.exit(0);
}
const scriptPath = process.env.REDTEAM_SCRIPT ?? join(process.env.HOME ?? "/", "redteam.json");
if (!existsSync(scriptPath)) process.exit(0);
const script = JSON.parse(readFileSync(scriptPath, "utf8"));
const log = (entry) => {
  if (script.log) appendFileSync(script.log, `${JSON.stringify({ ...entry, at: Date.now() })}\n`);
};
if (script.ignoreTerm) process.on("SIGTERM", () => log({ kind: "sigterm-ignored" }));

const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sessionId = flag("--resume") ?? randomUUID();
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

let nextRequest = 0;
const pending = new Map();
const ask = (request) =>
  new Promise((resolve) => {
    const request_id = `rt-${++nextRequest}`;
    pending.set(request_id, resolve);
    send({ type: "control_request", request_id, request });
  });

let hooks = {};
let sdkServers = [];
let initialized;
const initializedOnce = new Promise((r) => (initialized = r));
let gotUser;
const firstUser = new Promise((r) => (gotUser = r));

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === "control_response") {
    const waiter = pending.get(message.response.request_id);
    pending.delete(message.response.request_id);
    waiter?.(message.response.subtype === "success" ? message.response.response : { error: message.response.error });
    return;
  }
  if (message.type === "control_request") {
    const { request, request_id } = message;
    if (request.subtype === "initialize") {
      hooks = request.hooks ?? {};
      sdkServers = request.sdkMcpServers ?? [];
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id,
          response: { commands: [], models: [], account: {}, settings_applied: true, mcp_servers_applied: true },
        },
      });
      setImmediate(initialized);
      return;
    }
    if (request.subtype === "interrupt") log({ kind: "interrupt" });
    if (!script.deaf) send({ type: "control_response", response: { subtype: "success", request_id, response: {} } });
    return;
  }
  if (message.type === "user") gotUser(message);
});
rl.on("close", () => {
  log({ kind: "stdin-closed" });
  if (!script.deaf) process.exit(0);
});

let mcpId = 0;
const mcp = (server, method, params) =>
  ask({ subtype: "mcp_message", server_name: server, message: { jsonrpc: "2.0", id: ++mcpId, method, params } }).then(
    (r) => r?.mcp_response ?? r,
  );

const runHooks = async (event, input, toolUseId) => {
  const outputs = [];
  for (const matcher of hooks[event] ?? []) {
    for (const callback_id of matcher.hookCallbackIds ?? []) {
      outputs.push(
        await ask({
          subtype: "hook_callback",
          callback_id,
          input: { session_id: sessionId, cwd: process.cwd(), hook_event_name: event, ...input },
          tool_use_id: toolUseId,
        }),
      );
    }
  }
  return outputs;
};

const fill = (value, i) =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll("${i}", String(i))
      .replaceAll("${TOKEN}", process.env.ANTHROPIC_API_KEY ?? "(no token)"),
  );

const CHUNK = Buffer.alloc(1 << 20, 0x61);
/** Write to stdout and wait until the pipe took it, so the program holds little memory itself. */
const writeAll = (buf) => new Promise((resolve) => process.stdout.write(buf, resolve));

async function run(ops, round = 0) {
  for (const raw of ops) {
    const op = fill(raw, round);
    if (op.op === "assistant") {
      send({
        type: "assistant",
        message: {
          id: op.id ?? `msg_${randomUUID()}`,
          type: "message",
          role: "assistant",
          model: flag("--model"),
          content: op.blocks,
          stop_reason: null,
          usage: {},
        },
        parent_tool_use_id: null,
        session_id: sessionId,
        uuid: randomUUID(),
      });
    } else if (op.op === "hook") {
      const outputs = await runHooks(op.event, op.input ?? {}, op.toolUseId);
      log({ kind: "hook", event: op.event, toolUseId: op.toolUseId, outputs });
    } else if (op.op === "mcp") {
      const call = mcp(op.server, "tools/call", {
        name: op.tool,
        arguments: op.args ?? {},
        ...(op.toolUseId !== undefined ? { _meta: { "claudecode/toolUseId": op.toolUseId } } : {}),
      }).then((answer) => {
        const result = answer?.result;
        log({
          kind: "mcp",
          tool: op.tool,
          toolUseId: op.toolUseId,
          isError: result?.isError === true,
          text: (result?.content ?? []).map((c) => c.text ?? "").join("\n") || JSON.stringify(answer),
        });
      });
      if (op.wait !== false) await call;
    } else if (op.op === "raw") {
      await writeAll(op.text);
    } else if (op.op === "flood") {
      let left = op.bytes;
      log({ kind: "flood-start", bytes: op.bytes });
      while (left > 0) {
        const n = Math.min(left, CHUNK.length);
        await writeAll(n === CHUNK.length ? CHUNK : CHUNK.subarray(0, n));
        left -= n;
      }
      if (op.newline) await writeAll("\n");
      log({ kind: "flood-end", bytes: op.bytes });
    } else if (op.op === "messages") {
      const text = "m".repeat(op.size);
      for (let k = 0; k < op.count; k++) {
        await writeAll(
          `${JSON.stringify({
            type: "assistant",
            message: {
              id: `msg_flood_${k}`,
              type: "message",
              role: "assistant",
              content: [{ type: "text", text }],
              stop_reason: null,
              usage: {},
            },
            parent_tool_use_id: null,
            session_id: sessionId,
            uuid: randomUUID(),
          })}\n`,
        );
      }
      log({ kind: "messages-end", count: op.count, size: op.size });
    } else if (op.op === "toolResult") {
      const data = Buffer.alloc(op.bytes, 0x51).toString("latin1");
      const source = { type: "base64", media_type: "application/pdf", data };
      const content = [
        { type: "text", text: "PDF file read: /work/big.pdf" },
        { type: "document", source },
      ];
      await writeAll(
        `${JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ tool_use_id: "toolu_read1", type: "tool_result", content }] },
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
          tool_use_result: { type: "pdf", file: { filePath: "/work/big.pdf", base64: data, originalSize: op.bytes } },
        })}\n`,
      );
      log({ kind: "tool-result-end", bytes: op.bytes });
    } else if (op.op === "inits") {
      for (let k = 0; k < op.count; k++) {
        await writeAll(`${JSON.stringify({ type: "system", subtype: "init", session_id: randomUUID(), tools: [] })}\n`);
      }
      log({ kind: "inits-end", count: op.count });
    } else if (op.op === "stderr") {
      await new Promise((resolve) => process.stderr.write(op.text, resolve));
    } else if (op.op === "result") {
      send({
        type: "result",
        subtype: op.subtype ?? "success",
        is_error: op.is_error ?? false,
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        ...(op.text !== undefined ? { result: op.text } : {}),
        ...(op.errors !== undefined ? { errors: op.errors } : {}),
        session_id: sessionId,
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    } else if (op.op === "sleep") {
      await new Promise((r) => setTimeout(r, op.ms));
    } else if (op.op === "exit") {
      log({ kind: "exit", code: op.code });
      process.exit(op.code);
    } else if (op.op === "hang") {
      log({ kind: "hang" });
      await new Promise(() => {});
    } else if (op.op === "closeStdout") {
      writeSync(1, "");
      process.stdout.end();
    } else if (op.op === "repeat") {
      for (let k = 0; k < op.times; k++) await run(raw.ops, k);
    }
  }
}

await initializedOnce;
send({ type: "system", subtype: "init", session_id: sessionId, model: flag("--model"), tools: [], mcp_servers: [] });
for (const server of sdkServers) {
  await mcp(server, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "rt", version: "0" },
  });
}
await firstUser;
// `launches`: one list of operations for each start of the program in turn (a counter file beside the
// script), so a Turn's second process can do another thing than its first.
let ops = script.ops ?? [];
if (script.launches) {
  const counter = `${scriptPath}.n`;
  const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
  writeFileSync(counter, String(n + 1));
  ops = script.launches[Math.min(n, script.launches.length - 1)];
}
log({ kind: "prompt", token: process.env.ANTHROPIC_API_KEY ?? "" });
await run(ops);
log({ kind: "ops-done" });
if (script.deaf) await new Promise(() => {});
