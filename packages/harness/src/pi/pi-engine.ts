// The engine jr2 runs today: pi (ADR-0027). pi is the ENGINE, not the contract — jr2's record
// (`record.ts`), the seam's shapes (`engine.ts`) and the transcript (`transcript.ts`) are the
// contract — so everything that knows pi lives here, and this is the one module that imports
// pi-agent-core. `piAdapter` is the seam's adapter: pi-agent-core's `Agent` loop, its tool hooks,
// its abort and its steering queue, behind `Engine`. It makes the leading system message that
// carries the system prompt and the tools, which is how pi 1.x carries them. pi 1.x keeps no
// conversation, so the adapter's engine part is jr2's transcript, under `engine/pi`.

import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import {
  createInitialSystemMessage,
  toToolDeclaration,
  type SystemMessage,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type {
  Engine,
  EngineAdapter,
  EngineEvent,
  EngineListener,
  EngineMessage,
  EngineOptions,
  EngineTool,
  EngineToolResult,
} from "../engine/engine.ts";
import { ToolBarrier, type Place } from "../engine/tool-barrier.ts";
import { unlimitedPayload } from "../provider/provider.ts";
import { isEngineMessage } from "./pi-compaction.ts";
import { openEnginePart } from "../engine/transcript.ts";

/** The engine's name: its directory under the conversation (`engine/pi`). */
const ENGINE = "pi";

/** pi as the seam's adapter: its engine part is the transcript under `engine/pi`. */
export const piAdapter: EngineAdapter = {
  // pi-agent-core runs its loop in this process, and starts no process of its own (ADR-0076).
  loop: "harness",
  open: (seat, first, say) => openEnginePart(seat, ENGINE, first, say),
  make: (options) => piEngine(options),
};

/**
 * The seam's adapter (`engine.ts`): one pi `Agent` for one conversation, made once. For each run
 * it sets the model, the level and the tools, and puts the leading system message before the
 * context. pi compares the declarations in that message with the tools it runs before each request
 * (`declareToolChanges`); they are equal, so pi adds no system message of its own.
 *
 * The seam's messages are pi-ai's and pi's Compaction summary, which pi-coding-agent merges into
 * `CustomAgentMessages`, so the adapter passes them through without a copy. pi-coding-agent merges
 * other roles too, which jr2 never gives the loop; `isEngineMessage` (`pi-compaction.ts`) narrows
 * where pi's messages reach the seam. A seam tool becomes a pi tool here (`agentTool`).
 */
function piEngine(options: EngineOptions): Engine {
  const { hooks, models, maxRetries } = options;
  /** The seam's listeners, in subscription order. One pi listener tells them pi's events; a call
   * that ran tells its own `tool_end` (`agentTool`). */
  const listeners: EngineListener[] = [];
  const tell = async (event: EngineEvent, signal: AbortSignal): Promise<void> => {
    for (const listener of [...listeners]) await listener(event, signal);
  };
  /** The calls whose `tool_end` the adapter told itself, by id: pi's own end of each is not told
   * again. A count, because a provider can give two calls one id. */
  const toldEnds = new Map<string, number>();
  /** The throw of a listener at a `tool_end` that a call told (`agentTool`): pi makes a throw in a
   * tool's `execute` the call's error result, so the adapter keeps it, runs no later call, and
   * fails the run with it when the model answer's calls are done (`finishTurn`). */
  let listenerFailure: { error: unknown } | undefined;
  /** The tools of this run that are shared (`EngineTool.shared`). */
  let shared = new Set<string>();
  /** The order rule's line of the newest model answer, and the place of each call in it, by id. */
  let line: { answer: unknown; barrier: ToolBarrier; places: Map<string, Place[]> } | undefined;
  /** The leading system message of this run's context: the system prompt and the tools'
   * declarations, in order. It is never in the engine part, so a changed prompt or tools block
   * REPLACES it, as a system prompt is replaced. */
  let lead: SystemMessage | undefined;
  const agent: Agent = new Agent({
    // The transcript's identity rides as pi-ai's `sessionId` (a prompt-cache key).
    sessionId: options.id,
    // jr2 is not pi: no attribution headers on its requests.
    identity: { attribution: null },
    // The seam's order rule (`engine.ts`, ADR-0027) is the adapter's own line (`tool-barrier.ts`).
    // pi's `parallel` prepares every call of a model answer in the model's order (`tool_start`, then
    // `beforeToolCall`), and only then starts each prepared call's `execute`, at once; each call
    // waits in `execute` for its turn in the line. pi's `sequential` would hold a read behind the
    // read before it. pi's `parallel` alone would start a `publish` pick before the `bash` commit
    // written ahead of it ended (ADR-0027).
    toolExecution: "parallel",
    // pi's `Agent` does not forward `maxRetries`, so the stream states it.
    // A custom model with no limit at all sends none (`unlimitedPayload`, ADR-0018).
    streamFn: (streamModel, context, streamOptions) => {
      const onPayload = unlimitedPayload(streamModel, streamOptions?.onPayload);
      return models.streamSimple(streamModel, context, {
        ...streamOptions,
        maxRetries,
        ...(onPayload ? { onPayload } : {}),
      });
    },
    convertToLlm: (messages) => hooks.convertToLlm(messages.filter(isEngineMessage)),
    // Before EVERY provider request, the first one included: pi has appended and emitted the
    // pending messages. A context returned is what pi uses for this request and the rest of the
    // run; a throw is a failed run.
    prepareRequest: async (request, signal) => {
      const messages = await hooks.beforeRequest(signal);
      if (!messages) return undefined;
      return { context: { messages: lead ? [lead, ...messages] : messages, tools: request.context.tools ?? [] } };
    },
    // pi hands the VALIDATED args, and asks only about a call it prepared: a call of an unknown tool,
    // or with arguments that do not validate, gets pi's error result and no hook (`prepareToolCall`).
    // pi emits the model answer's `message_end` before it prepares the first call. A block's text is
    // the error result the model reads. A block that also aborts the run (the runaway watch) aborts
    // it HERE, before pi checks the signal the moment this hook returns: pi then answers the call
    // `Operation aborted` (`ToolCallBlock`). A call that the hook lets through takes its place in the
    // line here, in the model's order. A place whose call pi then does not run (the run aborted
    // before pi started the prepared calls) is never left: the abort ended its wait, and the line
    // is the model answer's alone.
    beforeToolCall: async ({ assistantMessage, toolCall, args }, signal) => {
      const verdict = hooks.beforeToolCall({ name: toolCall.name, args });
      if (verdict === undefined) {
        if (line?.answer !== assistantMessage) {
          line = { answer: assistantMessage, barrier: new ToolBarrier(), places: new Map() };
        }
        const place = line.barrier.join(shared.has(toolCall.name) ? "shared" : "exclusive", signal);
        line.places.set(toolCall.id, [...(line.places.get(toolCall.id) ?? []), place]);
        return undefined;
      }
      if (verdict.abortRun) agent.abort();
      return { block: true, reason: verdict.block };
    },
    // `{ action: "end" }` ends the run before pi polls the steering queue or makes a request.
    finishTurn: (_turn, signal) => {
      if (listenerFailure) throw listenerFailure.error;
      return hooks.endsRun() || signal?.aborted ? { action: "end" } : undefined;
    },
  });
  // The one pi listener: it tells the seam's listeners pi's events, in order, and awaits each. The
  // end of a call that ran is told already (`agentTool`).
  agent.subscribe(async (event, signal) => {
    if (event.type === "tool_execution_end") {
      const told = toldEnds.get(event.toolCallId) ?? 0;
      if (told > 0) {
        if (told === 1) toldEnds.delete(event.toolCallId);
        else toldEnds.set(event.toolCallId, told - 1);
        return;
      }
    }
    const seen = engineEvent(event);
    if (seen) await tell(seen, signal);
  });
  return {
    async run(run) {
      lead = createInitialSystemMessage(run.systemPrompt, run.tools.map(toToolDeclaration));
      agent.state.model = run.model;
      agent.state.thinkingLevel = run.thinkingLevel;
      shared = new Set(run.tools.filter((tool) => tool.shared).map((tool) => tool.name));
      line = undefined;
      listenerFailure = undefined;
      agent.state.tools = run.tools.map(agentTool);
      agent.state.messages = lead ? [lead, ...run.context] : run.context;
      // pi's `abort()` does not clear the queues.
      agent.clearAllQueues();
      await agent.prompt(run.prompt);
    },
    steer(text) {
      // The shape pi 0.82's `createUserMessage` made.
      agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    },
    abort() {
      agent.abort();
    },
    subscribe(listener) {
      listeners.push(listener);
      return () => {
        const at = listeners.indexOf(listener);
        if (at !== -1) listeners.splice(at, 1);
      };
    },
  };

  /** A call's place in the line, taken in `beforeToolCall`. pi starts the prepared calls' `execute`
   * in the model's order, so two calls with one id take their places in order. */
  function placeOf(toolCallId: string, name: string, signal: AbortSignal | undefined): Place {
    const places = line?.places.get(toolCallId);
    const place = places?.shift();
    if (place) return place;
    // Not taken today: pi runs `execute` only for a call that it prepared, and it prepares a call
    // only after `beforeToolCall` let it through. If a later pi skips the hook, the call still keeps
    // the rule.
    line ??= { answer: undefined, barrier: new ToolBarrier(), places: new Map() };
    return line.barrier.join(shared.has(name) ? "shared" : "exclusive", signal);
  }

  /**
   * A seam tool as pi runs it, under the order rule. pi wants a `label` (for a UI; it reads none)
   * and a result's `details`, which no model reads: the label is the name, and the result has no
   * details. pi's `onUpdate` (the partial results of a running call) is not passed on: no seam event
   * carries one.
   *
   * The call waits for its turn in the line, then asks `beforeToolRun`, then runs. It tells its own
   * `tool_end` before its place goes, so the next call starts after the result is told (the Turn
   * writes it to the engine part then: ADR-0031's restart reads it). The throw that pi makes the
   * error result is the text that `tool_end` carries.
   */
  function agentTool(tool: EngineTool): AgentTool {
    return {
      ...tool,
      label: tool.name,
      execute: async (toolCallId, params, signal) => {
        const place = placeOf(toolCallId, tool.name, signal);
        const runSignal = signal ?? new AbortController().signal;
        let ended: Pick<ToolResultMessage, "content" | "isError"> | undefined;
        try {
          const started = await place.started.then(
            () => true,
            () => false,
          );
          const verdict = hooks.beforeToolRun({ toolCallId, name: tool.name, args: params }, runSignal);
          // A block's text is the error result the model reads; a block that aborts the run reads
          // `Operation aborted`, as from `beforeToolCall` (`ToolCallBlock`).
          if (verdict?.abortRun) agent.abort();
          if (verdict !== undefined) throw new Error(verdict.abortRun ? "Operation aborted" : verdict.block);
          if (!started || runSignal.aborted || listenerFailure) throw new Error("Operation aborted");
          const result: EngineToolResult = await tool.execute(toolCallId, params, signal);
          ended = { content: result.content, isError: false };
          return { content: result.content, details: undefined };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          ended = { content: [{ type: "text", text }], isError: true };
          throw error;
        } finally {
          try {
            if (ended) {
              toldEnds.set(toolCallId, (toldEnds.get(toolCallId) ?? 0) + 1);
              await tell(
                { type: "tool_end", toolCallId, result: resultMessage(toolCallId, tool.name, ended) },
                runSignal,
              ).catch((error: unknown) => {
                listenerFailure ??= { error };
              });
            }
          } finally {
            place.leave();
          }
        }
      },
    };
  }
}

/** A tool result as the model reads it: pi's tool-result message (`createToolResultMessage`). */
function resultMessage(
  toolCallId: string,
  toolName: string,
  ended: Pick<ToolResultMessage, "content" | "isError">,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: ended.content,
    isError: ended.isError,
    timestamp: Date.now(),
  };
}

/** A pi event as the seam names it, or none: the seam has no use for the others. pi's `turn_end`
 * (one model answer and its tool results) is the seam's `step_boundary`. */
export function engineEvent(event: AgentEvent): EngineEvent | undefined {
  switch (event.type) {
    case "message_end":
      return isEngineMessage(event.message) ? { type: "message_end", message: event.message } : undefined;
    case "turn_end":
      return isEngineMessage(event.message)
        ? { type: "step_boundary", message: event.message, toolResults: event.toolResults }
        : undefined;
    case "tool_execution_start":
      return { type: "tool_start", toolCallId: event.toolCallId, name: event.toolName, args: event.args };
    case "tool_execution_end":
      return {
        type: "tool_end",
        toolCallId: event.toolCallId,
        result: resultMessage(event.toolCallId, event.toolName, {
          content: (event.result as { content?: ToolResultMessage["content"] } | undefined)?.content ?? [],
          isError: event.isError,
        }),
      };
    default:
      return undefined;
  }
}
