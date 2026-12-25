// The Menu and the Agent's MCP tools, presented to a guest harness (ADR-0086, ADR-0013, ADR-0079): a
// second presenter over `menu.ts`, beside `menu-tools.ts`. Each tool is an SDK MCP server's tool in the
// Harness: the Menu is the server `jr2`, so Claude Code names its tools `mcp__jr2__<event>`, the
// names that the Briefing and every receipt say (ADR-0029); each of the Agent's MCP servers is a server
// of its own name, so its tools are `mcp__<server>__<tool>`. The calls come over the guest agent's
// stream of `claude`, so no MCP server listens in the Sandbox, and no MCP token is there.
//
// The tools are the engine tools that the other presenter makes (`menuTools`, `mcpTools`): the same
// declarations, the same check of the arguments as the model wrote them, and the same answers. The
// check is pi's two steps (`checkedArguments`): the tool's `prepareArguments` (`strict-arguments.ts`),
// then pi-ai's validation, which refuses what the first step lets through for it to refuse. This
// module only serves them over MCP.
//
// Each tool is always in the model's tools (`anthropic/alwaysLoad`): Claude Code can put an MCP tool
// behind its tool search, and a pick that the model must search for is a pick that it does not see.

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk/core";
import { validateToolArguments, type Tool } from "@earendil-works/pi-ai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { EngineTool } from "../engine/engine.ts";

/**
 * The longest time one call of these servers may take, in ms. A pick can wait for a person's answer
 * (a Gate) for days; the Turn's own end, not a time, ends such a wait. This is the longest time a
 * timer of Node takes.
 */
export const CALL_TIMEOUT_MS = 2_147_483_647;

/** One MCP tool result, as the SDK's server answers it. */
export type CallResult = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
};

/** The key of an MCP call's `_meta` where Claude Code puts the id of the tool call (2.1.346). */
export const TOOL_USE_ID_META = "claudecode/toolUseId";

/** A decision that also hears the call's result: `refusal` (undefined: it runs), and `answered`, once,
 * with the result that the model reads, refused or run. */
export type CallWatch = { refusal: string | undefined; answered: (result: CallResult) => void };

/**
 * Whether a call runs: undefined, or the text that refuses it, or a `CallWatch`. Asked before each
 * call, with the tool's full name, the id of the tool call (from the call's `_meta`, when Claude Code
 * sends it) and the arguments as the model wrote them. Each Menu and MCP call of a guest harness
 * passes here, whatever the stream showed, so the Turn counts and prints these calls here (H-8).
 */
export type CallRefusal = (
  name: string,
  toolUseId: string | undefined,
  args: unknown,
) => string | undefined | CallWatch;

/**
 * The SDK MCP servers of `tools`, by server name. A tool's name is `mcp__<server>__<tool>`; a name of
 * another form is not served. `refuse` is asked before each call: a text refuses the call, and the
 * model reads it as the call's error result, with no change (ADR-0086). So the Turn's rules refuse a
 * Menu or MCP call here, not in a hook, whose refusal Claude Code frames as a hook error.
 */
export function claudeMcpServers(
  tools: readonly EngineTool[],
  refuse: CallRefusal = () => undefined,
): Record<string, McpSdkServerConfigWithInstance> {
  const byServer = new Map<string, Map<string, EngineTool>>();
  for (const tool of tools) {
    const named = /^mcp__(.+?)__(.+)$/s.exec(tool.name);
    if (!named) continue;
    const [, server, name] = named as unknown as [string, string, string];
    let served = byServer.get(server);
    if (!served) byServer.set(server, (served = new Map()));
    served.set(name, tool);
  }
  const out: Record<string, McpSdkServerConfigWithInstance> = {};
  for (const [server, served] of byServer) {
    const instance = new McpServer({ name: server, version: "1" }, { capabilities: { tools: {} } });
    instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...served].map(([name, tool]) => ({
        name,
        description: tool.description,
        inputSchema: tool.parameters as unknown as { type: "object"; [key: string]: unknown },
        _meta: { "anthropic/alwaysLoad": true },
      })),
    }));
    instance.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const tool = served.get(request.params.name);
      if (!tool) return errorResult(`no tool ${request.params.name} on the server ${server}`);
      const meta = request.params._meta as Record<string, unknown> | undefined;
      const toolUseId = typeof meta?.[TOOL_USE_ID_META] === "string" ? (meta[TOOL_USE_ID_META] as string) : undefined;
      const args = request.params.arguments ?? {};
      const decided = refuse(tool.name, toolUseId, args);
      const watch = typeof decided === "object" ? decided : undefined;
      const refusal = typeof decided === "object" ? decided.refusal : decided;
      const result = refusal !== undefined ? errorResult(refusal) : await callTool(tool, args, extra.signal);
      watch?.answered(result);
      return result;
    });
    out[server] = { type: "sdk", name: server, instance, timeout: CALL_TIMEOUT_MS };
  }
  return out;
}

/**
 * The arguments of a call of `tool`, checked as pi checks them before a call runs: the tool's
 * `prepareArguments`, then pi-ai's validation against the tool's schema. Throws the refusal, in pi's
 * words. Arguments that pass come back as they were written (`strict-arguments.ts`).
 */
export function checkedArguments(tool: EngineTool, args: unknown): unknown {
  const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
  return validateToolArguments(tool as unknown as Tool, {
    type: "toolCall",
    id: "",
    name: tool.name,
    arguments: prepared as never,
  });
}

/** One call: its arguments checked as the model wrote them, then run. A throw is the error result
 * that the model reads, as the engine makes it (the seam's contract, `engine.ts`). */
async function callTool(tool: EngineTool, args: unknown, signal: AbortSignal): Promise<CallResult> {
  try {
    const params = checkedArguments(tool, args);
    const result = await tool.execute("", params as never, signal);
    const content: CallResult["content"] = [];
    for (const part of result.content) {
      if (part.type === "text") content.push({ type: "text", text: part.text });
      else if (part.type === "image") content.push({ type: "image", data: part.data, mimeType: part.mimeType });
    }
    return { content };
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}

function errorResult(text: string): CallResult {
  return { content: [{ type: "text", text }], isError: true };
}
