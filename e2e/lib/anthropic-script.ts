// The wire of the @kind tier's scripted Anthropic Messages model (ADR-0038, ADR-0086): what the
// server in `e2e/lib/fake-anthropic.ts` reads from each request and writes in each answer.
// Pure, so a unit test pins it without a socket.
//
// The server stands behind `harness.catalog.anthropic.baseUrl` (ADR-0059). Three callers reach it:
//
//   - `jr2 up`'s provider preflight, from the check pod: pi's `checkModel` offers the one `ping`
//     tool and asks for it. The answer is one call of `ping`, at once.
//   - A Turn of an Agent whose guest harness is Claude Code (ADR-0086), through `proxy`'s route of
//     the guest harness (`model.jr2.internal`). A request of the Turn's conversation offers the Menu
//     (`mcp__jr2__<event>`, the SDK MCP server `jr2`). It is held until a step answers it: the Agent
//     is still thinking.
//   - Claude Code's own requests beside the conversation (a title, a summary, a check of a topic).
//     They offer no Menu tool. Each one gets a short text at once, so that nothing waits for a step
//     that does not know of it.
//
// Each answer states its usage, and the server keeps it, so a step can compare what `proxy` counted
// for the Turn (the Settlement's usage) with what the model said it spent.

import { isPreflight, PREFLIGHT_TOOL } from "./preflight.ts";

/** The prefix of a Menu tool, as Claude Code names a tool of the SDK MCP server `jr2` (ADR-0086). */
export const MENU_PREFIX = "mcp__jr2__";

/**
 * The text that the Harness gives a Turn whose `claude` ended in its middle, when it resumes it
 * (`CLAUDE_RESTARTED`, packages/harness/src/claude-code/claude-turn.ts). A black-box tier cannot import it:
 * `anthropic-script.test.ts` pins the copy against the source.
 */
export const CLAUDE_RESTARTED =
  "The machine restarted in the middle of your Turn, so the work of your last steps may be lost. Check what is done, then continue.";

/** What a request to `/v1/messages` is, for the server. */
export type RequestKind = "preflight" | "turn" | "side";

/** The tokens of one answer, in Anthropic's four counts. */
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** The usage of an answer to a request of the Turn's conversation, unless a step states another. Each
 * count is different, so a sum that takes one count for another is wrong. */
export const TURN_USAGE: Usage = { input: 1500, output: 40, cacheRead: 600, cacheWrite: 200 };

/** The usage of an answer to a request beside the conversation. */
export const SIDE_USAGE: Usage = { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 };

/** The usage of an answer to the provider preflight. */
export const PREFLIGHT_USAGE: Usage = { input: 9, output: 2, cacheRead: 0, cacheWrite: 0 };

/** The text of an answer to a request beside the conversation. */
export const SIDE_TEXT = "ok";

/** One content block of an answer. */
export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** The fields of a request body that the server reads. */
export type MessagesRequest = {
  model?: string;
  stream: boolean;
  /** The names of the offered tools, in their order; a server tool has its `name` too. */
  tools: string[];
};

/** The fields of a request body that the server reads, or undefined for a body that is not a JSON
 * object. */
export function readRequest(raw: string): MessagesRequest | undefined {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const b = body as { model?: unknown; stream?: unknown; tools?: unknown };
  const tools = Array.isArray(b.tools)
    ? b.tools.map((t: unknown) => {
        const name = (t as { name?: unknown } | null)?.name;
        return typeof name === "string" ? name : "?";
      })
    : [];
  return { ...(typeof b.model === "string" ? { model: b.model } : {}), stream: b.stream === true, tools };
}

/** The kind of a request to `/v1/messages`: the preflight, a request of the Turn's conversation (it
 * offers a Menu tool), or a request beside the conversation. */
export function kindOf(tools: readonly string[], raw: string): RequestKind {
  if (isPreflight([...tools], raw)) return "preflight";
  return tools.some((t) => t.startsWith(MENU_PREFIX)) ? "turn" : "side";
}

/** The answer that the server gives a request at once, or undefined for a request of the Turn, which
 * it holds: the preflight gets one call of `ping`, a request beside the conversation a short text. The
 * id of a tool call is `toolu_<seq>_0`, so a step can find its result in a later request. */
export function answerAtOnce(kind: RequestKind, seq: number): { blocks: Block[]; usage: Usage } | undefined {
  if (kind === "preflight") {
    return {
      blocks: [{ type: "tool_use", id: toolUseId(seq), name: PREFLIGHT_TOOL, input: {} }],
      usage: PREFLIGHT_USAGE,
    };
  }
  if (kind === "side") return { blocks: [{ type: "text", text: SIDE_TEXT }], usage: SIDE_USAGE };
  return undefined;
}

/** The id of the one tool call of the answer to request `seq`. */
export const toolUseId = (seq: number): string => `toolu_${seq}_0`;

/**
 * The text of the `tool_result` block for the tool call `id` in a request's messages, as Claude Code
 * sends it: a string, or a list of blocks whose text parts are joined. Undefined when no such block
 * is there, or when the body is not JSON.
 */
export function toolResultOf(raw: string, id: string): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages) {
    const content = (message as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const b = block as { type?: unknown; tool_use_id?: unknown; content?: unknown } | null;
      if (b?.type !== "tool_result" || b.tool_use_id !== id) continue;
      if (typeof b.content === "string") return b.content;
      if (!Array.isArray(b.content)) return "";
      return b.content
        .flatMap((part: unknown) => {
          const p = part as { type?: unknown; text?: unknown } | null;
          return p?.type === "text" && typeof p.text === "string" ? [p.text] : [];
        })
        .join("\n");
    }
  }
  return undefined;
}

/** The name of the offered tool that a step means by `tool`: the Menu's `mcp__jr2__<tool>`, else a
 * tool of that name (Claude Code's own, such as `Bash`). Undefined when the request offers neither. */
export function offered(tools: readonly string[], tool: string): string | undefined {
  const menu = `${MENU_PREFIX}${tool}`;
  if (tools.includes(menu)) return menu;
  return tools.includes(tool) ? tool : undefined;
}

/** The sum of a list of usages. */
export function sumUsage(list: readonly Usage[]): Usage {
  const sum: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of list) {
    sum.input += u.input;
    sum.output += u.output;
    sum.cacheRead += u.cacheRead;
    sum.cacheWrite += u.cacheWrite;
  }
  return sum;
}

/** Anthropic's `usage` of an answer, as `message_start` and a JSON answer give it. */
function wireUsage(u: Usage, output: number): Record<string, number> {
  return {
    input_tokens: u.input,
    cache_creation_input_tokens: u.cacheWrite,
    cache_read_input_tokens: u.cacheRead,
    output_tokens: output,
  };
}

/** The stop reason of an answer: `tool_use` when it calls a tool. */
export function stopReasonOf(blocks: readonly Block[]): "tool_use" | "end_turn" {
  return blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
}

/**
 * An answer as a stream of server-sent events, as Anthropic writes it: `message_start` with the
 * input counts (and an output of 1), a start, a delta and a stop of each block, then
 * `message_delta` with the stop reason and the output, then `message_stop`. `proxy` reads the
 * usage from `message_start` and `message_delta` (packages/custodian/internal/proxy/guest_turn.go).
 */
export function streamOf(id: string, model: string, blocks: readonly Block[], usage: Usage): string {
  const frames: string[] = [];
  const event = (name: string, data: unknown) => frames.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  event("message_start", {
    type: "message_start",
    message: {
      id,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: wireUsage(usage, 1),
    },
  });
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      event("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      event("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      });
    } else {
      event("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      event("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      });
    }
    event("content_block_stop", { type: "content_block_stop", index });
  });
  event("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReasonOf(blocks), stop_sequence: null },
    usage: { output_tokens: usage.output },
  });
  event("message_stop", { type: "message_stop" });
  return frames.join("");
}

/** An answer as one JSON message, for a request that does not stream. */
export function messageOf(id: string, model: string, blocks: readonly Block[], usage: Usage): Record<string, unknown> {
  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content: blocks,
    stop_reason: stopReasonOf(blocks),
    stop_sequence: null,
    usage: wireUsage(usage, usage.output),
  };
}

/** The answer to `/v1/messages/count_tokens`. `proxy` does not count it as usage. */
export function countOf(raw: string): { input_tokens: number } {
  return { input_tokens: Math.max(1, Math.ceil(raw.length / 4)) };
}

/** The name where a guest harness calls its model, in the Sandbox (`GuestModelName`,
 * packages/custodian/internal/proxy/guest_turn.go). */
export const GUEST_MODEL_HOST = "model.jr2.internal";

/** What `proxy` answers a request of the Sandbox to {@link GUEST_MODEL_HOST} that it refuses: the
 * status and Anthropic's error JSON. */
export type GuestRefusal = { status: number; body: { type: "error"; error: { type: string; message: string } } };

/**
 * The refusals of `proxy`'s route of a guest harness that the @kind tier provokes (ADR-0086,
 * ADR-0059), in `proxy`'s words (packages/custodian/internal/proxy/guest_turn.go). A black-box tier cannot
 * import them: `anthropic-script.test.ts` pins each one against the source.
 *
 * - `model`: a model that the Turn did not admit (403).
 * - `path`: a path that is not `/v1/messages` or `/v1/messages/count_tokens` (403).
 * - `webSearch`: a server tool whose type starts with `web_search` (403).
 * - `notLive`: a token that `proxy` does not hold, as after its Turn ended (401).
 */
export const guestRefusals = {
  model: (model: string, admitted: readonly string[]): GuestRefusal =>
    refusal(
      403,
      "permission_error",
      `the model ${JSON.stringify(model)} is not a model of this Turn: this Turn admits ${admitted.join(", ")}`,
    ),
  path: (): GuestRefusal =>
    refusal(
      403,
      "permission_error",
      `${GUEST_MODEL_HOST} serves POST /v1/messages and POST /v1/messages/count_tokens alone`,
    ),
  webSearch: (type: string): GuestRefusal =>
    refusal(
      403,
      "permission_error",
      `the server tool ${JSON.stringify(type)} is refused: it reaches the web past the Egress list`,
    ),
  notLive: (): GuestRefusal =>
    refusal(401, "authentication_error", "the token is not live: the token of a guest harness lives for one Turn"),
};

function refusal(status: number, type: string, text: string): GuestRefusal {
  return { status, body: { type: "error", error: { type, message: `jr2 custodian: ${text}` } } };
}

/**
 * The fault of a Turn of a guest harness whose Sandbox Image has no `claude` (ADR-0086): what the
 * Harness says when `claude --version` finds no program, with the range of versions that the pinned
 * Agent SDK supports (`checkClaudeVersion`, packages/harness/src/claude-code/claude-process.ts).
 * `anthropic-script.test.ts` pins the copy against the source.
 */
export const NO_CLAUDE =
  "the Sandbox Image has no claude program on its PATH, and an Agent with a guest harness needs 2.1.327 or newer, below 3.0.0 (ADR-0086)";
