// A fake `claude` for the tests of the Claude Code Turn (ADR-0086): it speaks the protocol that the
// Agent SDK speaks to Claude Code on stdin and stdout (stream-json, and the control requests for the
// initialize, the hooks, the SDK MCP servers and an interrupt), and it plays a script of model answers
// in place of a model. The test starts it through the guest agent, as the Harness starts `claude` in
// the Sandbox.
//
// The script is a JSON file that `FAKE_CLAUDE_SCRIPT` names:
//   { "version": "2.1.346", "log": "<file>", "answers": [ <answer>, ... ] }
// (`versionDelayMs`: `--version` answers after that time; `lingerMs`: at the end of its input the
// process does not exit, as claude 2.1.346 does while a background task runs; after that time it
// starts a turn of its own, which fails with a 401 because the token is withdrawn, and exits;
// `earlyResult`: at each prompt it first sends a success result with an empty text, as a resumed
// claude 2.1.346 does for a task that the end of its earlier process stopped)
// An answer is one of:
//   { "text": "..." }                     a model answer with no tool call
//   { "tools": [{ "name", "input" }] }    a model answer with these tool calls, in this order
//                                         (`ignoreStop`: a PostToolBatch `continue: false` does
//                                         not stop it, and the next answer comes)
//   { "hang": true }                      a model answer that never comes (until an interrupt;
//                                         `deaf`: not even then, only until the input closes)
//   { "exit": <code> }                    the process ends here, in the middle of the Turn
//                                         (`dropSession`: and its session file is gone, as a new
//                                         container's is; `stderr`: it writes this text to stderr
//                                         first)
// The answers are read across processes in order (the cursor is a file beside the log), so the next
// Submission, or a resumed process, takes up the next answer.
//
// Each thing that the fake sees is a line of JSON in the log, with the time (`at`): its argv and its
// env (the names that the Harness sets), each tool result, each text that a hook adds, an interrupt,
// the end of its input. A resumed process logs the entries of the session that it resumed: what the
// model reads of the earlier Turns.
//
// It frames the texts of the hooks as `claude` 2.1.346 does, so a test reads what the model reads
// (checked against the real program and a fake Messages server):
//   - a PreToolUse deny is the call's error result `PreToolUse:<tool> hook error: <reason>`;
//   - an MCP tool's error result is the server's text, with no change;
//   - the additional context of PostToolBatch, which runs once after all the calls of a model
//     answer (also refused ones), is a system message `PostToolBatch hook additional context: <text>`,
//     the last message of the next request (the real program ends it with its own `<total_tokens>`
//     note, which the fake leaves out);
//   - the additional context of Stop is a user message
//     `<system-reminder>\nStop hook additional context: <text>\n</system-reminder>`;
//   - a PostToolBatch `continue: false` stops the run after that model answer: the results stay in
//     the session as they were, then a system message
//     `PostToolBatch hook stopped continuation: <stopReason>`, and the result is a success;
//   - an interrupt replaces the result of each call of the model answer that is in flight with
//     `REJECTED`, as an error, then the session has the user message
//     `[Request interrupted by user for tool use]`, and the result is `error_during_execution`.
// Claude Code names the tool call in the `_meta` of each MCP call (`claudecode/toolUseId`).
//
// It runs only when `FAKE_CLAUDE_SCRIPT` is set: `node --test` runs each script under `test/`.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

if (!process.env.FAKE_CLAUDE_SCRIPT) process.exit(0);

/** What claude 2.1.346 puts in place of the result of a call that an interrupt found in flight. */
const REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const INTERRUPTED = "[Request interrupted by user for tool use]";

const script = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCRIPT, "utf8"));
const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  if (script.noVersion) process.exit(127);
  if (script.versionDelayMs) await new Promise((r) => setTimeout(r, script.versionDelayMs));
  process.stdout.write(`${script.version ?? "2.1.346"} (Claude Code)\n`);
  process.exit(0);
}

const log = (entry) => appendFileSync(script.log, `${JSON.stringify({ ...entry, at: Date.now() })}\n`);
const cursorFile = `${script.log}.cursor`;
const nextAnswer = () => {
  const at = existsSync(cursorFile) ? Number(readFileSync(cursorFile, "utf8")) : 0;
  writeFileSync(cursorFile, String(at + 1));
  return script.answers[at] ?? { text: "(the script has no more answers)" };
};

const flag = (name) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return undefined;
};

const env = process.env;
log({
  kind: "start",
  argv,
  cwd: process.cwd(),
  env: Object.fromEntries(
    Object.entries(env).filter(([k]) => /^(ANTHROPIC_|CLAUDE_|DISABLE_)/.test(k) && k !== "CLAUDE_AGENT_SDK_VERSION"),
  ),
});

// The session's file, where Claude Code keeps it: under the config folder, in the project folder.
const projects = join(
  env.CLAUDE_CONFIG_DIR ?? join(env.HOME, ".claude"),
  "projects",
  env.CLAUDE_CODE_PROJECT_DIR_NAME ?? "x",
);
let sessionId = flag("--resume");
if (sessionId !== undefined) {
  if (!existsSync(join(projects, `${sessionId}.jsonl`))) {
    log({ kind: "no-session", sessionId });
    process.stderr.write(`No conversation found with session ID: ${sessionId}\n`);
    process.exit(1);
  }
  const kept = readFileSync(join(projects, `${sessionId}.jsonl`), "utf8");
  log({
    kind: "resumed",
    sessionId,
    bytes: kept.length,
    entries: kept
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  });
} else {
  sessionId = randomUUID();
}
const sessionFile = join(projects, `${sessionId}.jsonl`);
const keepSession = (entry) => {
  mkdirSync(dirname(sessionFile), { recursive: true });
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
};

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

// Control requests that the fake sends, by id: each waits for the SDK's control_response.
let nextRequest = 0;
const pending = new Map();
const ask = (request) =>
  new Promise((resolve, reject) => {
    const request_id = `fake-${++nextRequest}`;
    pending.set(request_id, { resolve, reject });
    send({ type: "control_request", request_id, request });
  });

let hooks = {};
let sdkServers = [];
let initialized;
const initializedOnce = new Promise((r) => (initialized = r));
let interrupted = false;
let wake = () => {};
/** Resolves at the next interrupt: a call in flight stops waiting for its result. */
let onInterrupt = () => {};
let interruptCame = new Promise((r) => (onInterrupt = r));
const users = [];
let userWaiter;

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  const message = JSON.parse(line);
  if (message.type === "control_response") {
    const waiter = pending.get(message.response.request_id);
    pending.delete(message.response.request_id);
    if (message.response.subtype === "success") waiter?.resolve(message.response.response);
    else waiter?.reject(new Error(message.response.error));
    return;
  }
  if (message.type === "control_request") {
    const { request, request_id } = message;
    if (request.subtype === "initialize") {
      hooks = request.hooks ?? {};
      sdkServers = request.sdkMcpServers ?? [];
      log({
        kind: "initialize",
        settings: request.settings,
        appendSystemPrompt: request.appendSystemPrompt,
        sdkMcpServers: sdkServers,
      });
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
    if (request.subtype === "interrupt") {
      log({ kind: "interrupt" });
      interrupted = true;
      wake();
      onInterrupt();
      send({ type: "control_response", response: { subtype: "success", request_id, response: {} } });
      return;
    }
    send({ type: "control_response", response: { subtype: "success", request_id, response: {} } });
    return;
  }
  if (message.type === "user") {
    users.push(message);
    if (userWaiter) {
      const w = userWaiter;
      userWaiter = undefined;
      w();
    }
  }
});
rl.on("close", () => {
  log({ kind: "stdin-closed" });
  if (!script.lingerMs) process.exit(0);
  setTimeout(() => {
    log({ kind: "late-turn" });
    const late = "API Error: 401 authentication_error";
    send({
      type: "assistant",
      message: {
        id: "msg_late",
        type: "message",
        role: "assistant",
        model: flag("--model"),
        content: [{ type: "text", text: late }],
        stop_reason: null,
        usage: {},
      },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: randomUUID(),
    });
    send({
      type: "result",
      subtype: "success",
      is_error: true,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      result: late,
      session_id: sessionId,
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    setTimeout(() => process.exit(0), 50);
  }, script.lingerMs);
});
process.on("SIGTERM", () => {
  log({ kind: "sigterm" });
  process.exit(143);
});

const nextUser = async () => {
  while (users.length === 0) await new Promise((r) => (userWaiter = r));
  return users.shift();
};

/** Run every hook callback of `event`; the outputs, in order. */
const runHooks = async (event, input, toolUseId) => {
  const outputs = [];
  for (const matcher of hooks[event] ?? []) {
    for (const callback_id of matcher.hookCallbackIds ?? []) {
      outputs.push(
        await ask({
          subtype: "hook_callback",
          callback_id,
          input: {
            session_id: sessionId,
            transcript_path: sessionFile,
            cwd: process.cwd(),
            hook_event_name: event,
            ...input,
          },
          tool_use_id: toolUseId,
        }),
      );
    }
  }
  return outputs;
};

let mcpId = 0;
const mcp = (server, method, params) =>
  ask({ subtype: "mcp_message", server_name: server, message: { jsonrpc: "2.0", id: ++mcpId, method, params } }).then(
    (r) => r.mcp_response,
  );

// The SDK's servers, as Claude Code connects them: initialize, then the tool list.
const connectServers = async () => {
  const listed = {};
  for (const server of sdkServers) {
    await mcp(server, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake", version: "0" },
    });
    const list = await mcp(server, "tools/list", {});
    listed[server] = (list.result?.tools ?? []).map((t) => ({
      name: t.name,
      alwaysLoad: t._meta?.["anthropic/alwaysLoad"] === true,
      inputSchema: t.inputSchema,
    }));
  }
  log({ kind: "tools", listed });
};

let messageNo = 0;
const runTool = async (call) => {
  const pre = await runHooks(
    "PreToolUse",
    { tool_name: call.name, tool_input: call.input, tool_use_id: call.id },
    call.id,
  );
  const denied = pre.find((o) => o?.hookSpecificOutput?.permissionDecision === "deny");
  let text;
  let isError = false;
  if (denied) {
    text = `PreToolUse:${call.name} hook error: ${denied.hookSpecificOutput.permissionDecisionReason}`;
    isError = true;
  } else if (call.name.startsWith("mcp__")) {
    const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(call.name);
    // An interrupt does not wait for the call: its result is replaced (below).
    const answer = await Promise.race([
      mcp(server, "tools/call", {
        name: tool,
        arguments: call.input,
        _meta: { "claudecode/toolUseId": call.id },
      }),
      interruptCame.then(() => ({ interrupted: true })),
    ]);
    if (answer.interrupted) {
      text = REJECTED;
      isError = true;
    } else if (answer.error) {
      text = answer.error.message;
      isError = true;
    } else {
      text = (answer.result.content ?? []).map((c) => c.text ?? "").join("\n");
      isError = answer.result.isError === true;
    }
  } else {
    text = `ran ${call.name}`;
  }
  // After a deny, neither PostToolUse nor PostToolUseFailure runs.
  if (!denied) {
    await runHooks(
      isError ? "PostToolUseFailure" : "PostToolUse",
      isError
        ? { tool_name: call.name, tool_input: call.input, tool_use_id: call.id, error: text }
        : { tool_name: call.name, tool_input: call.input, tool_response: text, tool_use_id: call.id },
      call.id,
    );
  }
  log({ kind: "tool-result", name: call.name, id: call.id, text, isError, denied: denied !== undefined });
  return {
    result: { type: "tool_result", tool_use_id: call.id, content: text, is_error: isError },
    call: { tool_name: call.name, tool_input: call.input, tool_use_id: call.id, tool_response: text },
  };
};

const result = (subtype) =>
  send({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: subtype === "success" ? "done" : undefined,
    session_id: sessionId,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  });

const main = async () => {
  await initializedOnce;
  send({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: flag("--model"),
    tools: [],
    mcp_servers: [],
    cwd: process.cwd(),
  });
  await connectServers();
  for (;;) {
    const user = await nextUser();
    interrupted = false;
    interruptCame = new Promise((r) => (onInterrupt = r));
    const prompt =
      typeof user.message.content === "string"
        ? user.message.content
        : user.message.content.map((c) => c.text ?? "").join("\n");
    log({ kind: "prompt", text: prompt });
    keepSession({ type: "user", text: prompt });
    if (script.earlyResult) {
      log({ kind: "early-result" });
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1,
        duration_api_ms: 0,
        num_turns: 0,
        result: "",
        session_id: sessionId,
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    }
    let turnDone = false;
    /** `{ fail }`: the Turn ends with an error result that carries this text, as claude's does when
     * its API calls failed. */
    let failed;
    while (!turnDone) {
      if (interrupted) break;
      const answer = nextAnswer();
      if (answer.fail !== undefined) {
        log({ kind: "fail", text: answer.fail });
        failed = answer.fail;
        break;
      }
      if (answer.exit !== undefined) {
        log({ kind: "exit", code: answer.exit });
        if (answer.dropSession) rmSync(sessionFile, { force: true });
        if (answer.stderr !== undefined) await new Promise((resolve) => process.stderr.write(answer.stderr, resolve));
        process.exit(answer.exit);
      }
      if (answer.hang) {
        log({ kind: "hang" });
        if (answer.deaf) await new Promise(() => {});
        await new Promise((r) => (wake = r));
        break;
      }
      const id = `msg_${process.pid}_${++messageNo}`;
      const calls = (answer.tools ?? []).map((t, k) => ({
        id: `toolu_${process.pid}_${messageNo}_${k}`,
        name: t.name,
        input: t.input ?? {},
      }));
      const content = [
        ...(answer.text ? [{ type: "text", text: answer.text }] : []),
        ...calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input })),
      ];
      // As Claude Code streams them: one message on the wire for each content block, one id.
      for (const block of content) {
        send({
          type: "assistant",
          message: {
            id,
            type: "message",
            role: "assistant",
            model: flag("--model"),
            content: [block],
            stop_reason: null,
            usage: {},
          },
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
        });
      }
      keepSession({ type: "assistant", id, content });
      if (calls.length === 0) {
        const stop = await runHooks("Stop", { stop_hook_active: false, last_assistant_message: answer.text ?? "" });
        const more = stop
          .map((o) => o?.hookSpecificOutput?.additionalContext ?? (o?.decision === "block" ? o.reason : undefined))
          .filter(Boolean)
          .map((text) => `<system-reminder>\nStop hook additional context: ${text}\n</system-reminder>`);
        log({ kind: "stop", contexts: more });
        if (more.length === 0) turnDone = true;
        continue;
      }
      const results = [];
      const batch = [];
      for (const call of calls) {
        if (interrupted) break;
        const { result: r, call: done } = await runTool(call);
        results.push(r);
        batch.push(done);
      }
      // The step boundary: once, after all the calls of the model answer.
      let stopped;
      if (!interrupted) {
        const post = await runHooks("PostToolBatch", { tool_calls: batch });
        const contexts = post
          .map((o) => o?.hookSpecificOutput?.additionalContext)
          .filter(Boolean)
          .map((text) => `PostToolBatch hook additional context: ${text}`);
        stopped = post.find((o) => o?.continue === false);
        log({
          kind: "batch",
          calls: batch.map((c) => c.tool_name),
          contexts,
          ...(stopped ? { stopped: stopped.stopReason ?? "" } : {}),
        });
        for (const text of contexts) keepSession({ type: "system", text });
      }
      // An interrupt before the step boundary: the result of the call in flight is `REJECTED`
      // (`runTool`), and the calls after it do not run.
      for (const r of results)
        keepSession({ type: "tool_result", id: r.tool_use_id, text: r.content, isError: r.is_error });
      if (interrupted) keepSession({ type: "user", text: INTERRUPTED });
      if (stopped) {
        keepSession({ type: "system", text: `PostToolBatch hook stopped continuation: ${stopped.stopReason ?? ""}` });
        if (!answer.ignoreStop) turnDone = true;
      }
      send({
        type: "user",
        message: { role: "user", content: results },
        parent_tool_use_id: null,
        session_id: sessionId,
        uuid: randomUUID(),
      });
    }
    if (failed !== undefined) {
      send({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [failed],
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        session_id: sessionId,
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      continue;
    }
    result(interrupted ? "error_during_execution" : "success");
  }
};

main().catch((err) => {
  log({ kind: "crash", message: String(err?.stack ?? err) });
  process.exit(3);
});
