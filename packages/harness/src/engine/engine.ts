// The engine seam (ADR-0027): what the Turn (`turn.ts`) needs from the engine that runs a model's
// requests and their tool calls. pi is the engine, not the contract: `pi-engine.ts` is the one
// adapter, and the one module that imports pi-agent-core. The Harness's choice of adapter is
// `engine-choice.ts`. The Turn gives the engine one Submission's run — the model, the level, the
// system prompt, the tools, the context and the prompt — and hears the run as events. The hooks
// below are the Turn's decisions inside a run (Compaction, the runaway watch, the provider's
// messages). How the engine carries the system prompt and the tools, how it queues a steer, and how
// it streams a request stay behind the seam.
//
// The messages, the tool declarations and the model registry are pi-ai's: that is the provider
// library (`provider.ts`), not the engine, and every engine sends its requests through it.
//
// Four facts of every run that the Turn depends on:
//
//   - The engine runs the tool calls of one model answer by one order rule (`tool-barrier.ts`): a
//     fair line in the order the model wrote them. A shared call (`EngineTool.shared`: `read`,
//     `grep`, `find`) starts when no earlier exclusive call is in the line or running, beside at
//     most 7 other shared calls. An exclusive call (every other tool: `write`, `edit`, `bash`, each
//     MCP tool, each Menu pick) starts when every earlier call has ended, and no later call starts
//     before it ends. So a call sees what each earlier exclusive call did (a `bash` commit before a
//     `publish` pick, a `write` before a `bash` test run). The engine tells `tool_start` and asks
//     `beforeToolCall` about every call of a model answer, in the model's order, before any call of
//     it runs; it asks `beforeToolRun` when a call's turn in the line comes, and tells the call's
//     `tool_end` before any call that waits for it starts. The calls can end in another order than
//     the model's: the Turn writes their results in the model's order (`turn.ts`). After an abort,
//     no call of that model answer starts. A call that the abort finds in the line gets
//     `beforeToolRun`'s text, or `Operation aborted`; a call that the engine did not take up (no
//     `tool_start`) gets no result.
//     A model answer that hit the output limit (`length`) is the exception: the engine answers each
//     call of it with its own error, and runs none of them.
//   - The engine tells a model answer (`message_end`) before it asks `beforeToolCall` about any
//     call of it, and it asks only about a call of a tool the run has, with valid arguments. So the
//     Turn knows the first pick of each model answer that the engine prepared, and a second pick of
//     one model answer does not run: the model wrote it before it read the first pick's answer
//     (ADR-0024).
//   - The engine runs no tool call of a model answer that ended `error` or `aborted`, and makes no
//     request after it: that model answer is the run's last (`turn.ts`, `settleCutPicks` and the
//     step boundary).
//   - A run that a throw ends before a provider answers (from `beforeRequest` or from a listener)
//     still ends with an assistant message. Its `stopReason` is `error`, or `aborted` when the run
//     was aborted, and every usage number is 0 (`turn.ts`, `isFailureShell`).

import type {
  Api,
  ImageContent,
  Message,
  Model,
  Models,
  ModelThinkingLevel,
  TextContent,
  Tool,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { Static, TSchema } from "typebox";
import type { EngineSeat } from "./record.ts";
import type { EnginePart } from "./transcript.ts";

/** A Compaction's summary as the loop carries it (ADR-0036): the context's first message after a
 * cut, in pi's shape (pi-coding-agent's `CompactionSummaryMessage`, which its root does not
 * export). `convertToLlm` makes it pi's user message that the model reads (`turn.ts`). */
export type CompactionSummaryMessage = {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
};

/** A message the loop carries: a provider message, or a Compaction's summary. */
export type EngineMessage = Message | CompactionSummaryMessage;

/** A tool's result: the content the model reads. */
export type EngineToolResult = { content: (TextContent | ImageContent)[] };

/**
 * A tool in the shape the engine runs: a Working tool, an MCP tool or a Menu item. The declaration (`name`,
 * `description`, `parameters`) is what the model reads. `execute` gets the call's id (pi's
 * argument order; no jr2 tool reads it) and the validated arguments, and throws on failure: the
 * engine makes the throw the error result that the model reads. `prepareArguments` shapes the raw
 * arguments before the validation (`edit`'s legacy form).
 */
export interface EngineTool<P extends TSchema = TSchema> extends Tool<P> {
  /** The call changes nothing, so it runs beside the other shared calls of its model answer (the
   * order rule, above). A tool that does not say so is exclusive. */
  shared?: true;
  prepareArguments?: (args: unknown) => Static<P>;
  execute: (toolCallId: string, params: Static<P>, signal?: AbortSignal) => Promise<EngineToolResult>;
}

/** What the engine tells its listeners, in the order it occurs. A model answer is one request's
 * assistant message; each of its tool calls is a step (GLOSSARY.md). */
export type EngineEvent =
  /** A message is complete: the prompt, a steer, a model answer, or a tool result. */
  | { type: "message_end"; message: EngineMessage }
  /** A model answer and every tool result of it are complete: the step boundary (GLOSSARY.md,
   * ADR-0029). A message that is steered here is the next request's newest message. */
  | { type: "step_boundary"; message: EngineMessage; toolResults: ToolResultMessage[] }
  /** The engine takes up a tool call. It tells it for EVERY call of a model answer that it handles,
   * in the model's order, before it checks the tool or the arguments, and before any call of the
   * model answer runs: a call of an unknown tool, or with arguments that do not validate, is taken
   * up too. `args` are the arguments as the model wrote them. A listener may `abort` the run here:
   * then no call of the model answer runs. This call, and each call before it that `beforeToolCall`
   * let through, reads `Operation aborted`; a call that `beforeToolCall` blocked reads the block's
   * text, and a call of an unknown tool, or with invalid arguments, reads the engine's own error for
   * it. */
  | { type: "tool_start"; toolCallId: string; name: string; args: unknown }
  /** A tool call ends, with the result the model reads. The calls of one model answer can end in
   * any order. Each result's `message_end` comes later, in the model's order, after the last call
   * of the model answer ends. */
  | { type: "tool_end"; toolCallId: string; result: ToolResultMessage };

/** A listener gets the run's abort signal. The engine awaits each listener, in subscription order,
 * before it goes on; a listener that throws fails the run. */
export type EngineListener = (event: EngineEvent, signal: AbortSignal) => void | Promise<void>;

/** One Submission's run. */
export type EngineRun = {
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
  /** The instructions and the Briefing's standing part. With the tools' declarations it leads each
   * request, and a changed one replaces the last one: it is never appended. */
  systemPrompt: string;
  tools: EngineTool[];
  /** The conversation so far, without the system prompt: the engine part's context. */
  context: EngineMessage[];
  prompt: string;
};

/** What `beforeToolCall` returns to block a call. */
export type ToolCallBlock = {
  /** The call does not run. Without `abortRun`, the model reads this text as the call's error
   * result. */
  block: string;
  /** Also abort the run, as `Engine.abort()` does: no other tool call and no other request. The
   * model then reads `Operation aborted` as the call's error result, not `block`. From
   * `beforeToolCall`, no call of the model answer has run: the calls before this one that
   * `beforeToolCall` let through read `Operation aborted`, and the calls after it do not run and get
   * no result. */
  abortRun?: true;
};

/** The Turn's decisions inside a run. Set once for each conversation; they read the Turn's own
 * per-Submission state. */
export type EngineHooks = {
  /** The messages the provider gets, from the loop's. It must not throw. */
  convertToLlm(messages: EngineMessage[]): Message[];
  /** Before each provider request, the first one included, after the pending messages are
   * complete. A context returned (without the system prompt) replaces the run's, for this request
   * and the next ones. A throw fails the run. */
  beforeRequest(signal: AbortSignal | undefined): Promise<EngineMessage[] | undefined>;
  /** Before each tool call of a tool the run has, with the validated arguments, in the model's
   * order, before any call of the model answer runs (the order rule, above). A call of an unknown
   * tool, or with arguments that do not validate, gets the engine's error result and no hook. A
   * block returned stops the call. It must not throw. */
  beforeToolCall(call: { name: string; args: unknown }): ToolCallBlock | undefined;
  /** When the order rule lets a call start, right before it runs: each call that the engine ran
   * `beforeToolCall` for, and did not block. The calls before it that it waits for have ended, and
   * their `tool_end` is told. When an abort ended the call's wait, `signal` is aborted and the call
   * does not run. A block returned stops the call: the model reads its text as the call's error
   * result, or `Operation aborted` with `abortRun`. With no block after an abort, the model reads
   * `Operation aborted`. It must not throw. */
  beforeToolRun(
    call: { toolCallId: string; name: string; args: unknown },
    signal: AbortSignal,
  ): ToolCallBlock | undefined;
  /** At each step boundary: true ends the run, with no steer and no other request. An aborted run
   * ends there too. It must not throw. */
  endsRun(): boolean;
};

/** What makes an engine for one conversation. */
export type EngineOptions = {
  /** The engine part's identity: a provider's prompt-cache key (pi-ai's `sessionId`). */
  id: string;
  /** The model registry each request streams through (`provider.ts`). */
  models: Models;
  /** The provider retries of each request (ADR-0016, ADR-0064). */
  maxRetries: number;
  hooks: EngineHooks;
};

/**
 * The engine of one conversation, made once and run once for each Submission. One run at a time.
 */
export interface Engine {
  /** Run one Submission. Nothing that was steered before this call reaches it. It resolves when
   * the run ends, also after a provider error or an abort: the outcome is on the last assistant
   * message (`message_end`). */
  run(run: EngineRun): Promise<void>;
  /** Queue a user message for the run's next request. */
  steer(text: string): void;
  /** Abort the run in flight: no other request, no other tool call. It does not throw, and it does
   * nothing when no run is in flight. */
  abort(): void;
  /** Returns the unsubscribe. */
  subscribe(listener: EngineListener): () => void;
}

/**
 * An engine adapter: it opens its engine part (ADR-0031) and makes its engine, for one
 * conversation. The part is jr2's transcript (`transcript.ts`), which the Turn and Compaction read
 * and write; the adapter chooses its directory under the conversation (`engine/<name>`), so a
 * Harness on another engine does not read this engine's part, and continues from the record.
 */
export type EngineAdapter = {
  /**
   * Where the engine runs its loop. `"harness"`: in the Harness process, as pi does, so that only
   * the engine's tools run in the domain. `"domain"`: in a process of its own, which the spawner
   * starts in the domain. jr2 refuses `"domain"` (`refuseEngineInDomain`): every process of the
   * domain sees, signals and traces each other, so a sibling Agent's code could write the engine's
   * stdin, read its environ and forge its Menu calls (ADR-0076). ADR-0076 names what an engine
   * outside the Harness process needs first.
   */
  readonly loop: "harness" | "domain";
  /** The conversation's engine part: opened from `seat`, or new and seeded with the record's
   * history. `first` is the first Turn's: the transcript's header, and the identity a seeded
   * assistant message is written under. `say` is where a fallback is logged. */
  open(
    seat: EngineSeat | undefined,
    first: { cwd: string; model: Model<Api> },
    say?: (line: string) => void,
  ): EnginePart;
  make(options: EngineOptions): Engine;
};

/** The adapter, when its engine runs its loop in the Harness process; else a throw (ADR-0076). */
export function refuseEngineInDomain(adapter: EngineAdapter): EngineAdapter {
  if (adapter.loop !== "harness") {
    throw new Error(
      `the engine adapter runs its engine in the Sandbox (loop: ${String(adapter.loop)}): every Agent of the Sandbox ` +
        "shares it, so another Agent's code could drive that engine. jr2 runs an engine's loop in the " +
        "Harness process only (ADR-0076)",
    );
  }
  return adapter;
}
