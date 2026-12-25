// The Harness prints the conversation, and `kubectl logs` reads it (ADR-0023) — over the engine's
// in-process event stream (ADR-0027; the retired shim needed a loopback SSE client). Reasoning,
// and jr2's own answers: prompts, assistant text, thinking, tool calls with TRUNCATED inputs, and
// each Menu pick's answer under the same bound, cut in its middle. A Working tool's RESULT is never
// read: that is a boundary (ADR-0023, and the ADR-0014 exception it takes), not an unfinished
// implementation.
// Truncation is load-bearing too — kubelet rotates at 10Mi and drops the remainder, so an
// untruncated turn loses its own beginning.

import type { Api, AssistantMessage, Model, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { EngineEvent, EngineMessage } from "../engine/engine.ts";
import type { RanAt } from "../provider/provider.ts";
import { MENU_TOOL_PREFIX } from "./menu-tools.ts";
import type { EchoEvent } from "@jr2/agent-protocol/wire";

/** What the printer needs from the engine (`engine.ts`): the in-process event stream. */
export type PrinterSource = {
  subscribe(listener: (event: EngineEvent) => void): () => void;
};

/** Where the lines go — `process.stdout` (the pod log) unless a test collects them. `keep`, when
 * present, gets each body of a conversation line as well: the kept conversation (`keep.ts`,
 * ADR-0023), one entry per body, with the same cut as the print. */
export type PrinterOut = { write(chunk: string): void; keep?(body: string): void };

/** The name a tool prints under (ADR-0023). A Menu tool surfaces to the model as `mcp__jr2__<name>`
 * (ADR-0013), and the log shows the bare name. An MCP tool, `mcp__<server>__<tool>`, prints as
 * `<server>/<tool>` (ADR-0079), so a call of a service never prints as a pick. */
export function printedToolName(toolName: string): string {
  if (toolName.startsWith(MENU_TOOL_PREFIX)) return toolName.slice(MENU_TOOL_PREFIX.length);
  const mcp = /^mcp__([a-z][a-z0-9-]*)__(.+)$/s.exec(toolName);
  return mcp ? `${mcp[1]}/${mcp[2]}` : toolName;
}

/**
 * One bound for every input and every pick's answer, set high enough that an ordinary call prints
 * whole: a command, a review summary, a patch hunk, a receipt with the paragraph after a push. Only
 * the outliers cut (a command Effect's long output, cut in its middle), and the 10Mi budget still
 * holds — an Agent makes hundreds of calls per run, not thousands of them at 2 KiB each.
 */
const MAX_INPUT = 2000;

/** Cut is visible: a bare prefix reads as a bug, `…` reads as the bound doing its job. */
function bound(text: string): string {
  return text.length > MAX_INPUT ? `${text.slice(0, MAX_INPUT)}…` : text;
}

/**
 * A pick's answer under the same bound, cut in its MIDDLE (ADR-0023): its head is the receipt, and
 * its end is what follows the reply — the paragraph after a push, "Allowed now" — so both stay, and
 * the cut says how many characters it dropped. The log's copy only: the model reads the whole answer.
 */
export function boundAnswer(text: string): string {
  if (text.length <= MAX_INPUT) return text;
  const half = MAX_INPUT / 2;
  return `${text.slice(0, half)}… [${text.length - 2 * half} characters cut] …${text.slice(-half)}`;
}

/** A path for Write/Edit/Read (whole — a path is already short), the command for Bash, else JSON. */
export function renderToolInput(toolName: string, input: unknown): string {
  const arg = (input ?? {}) as Record<string, unknown>;
  const bare = printedToolName(toolName);
  const path = arg.file_path ?? arg.path;
  if (/^(write|edit|read)$/i.test(bare) && typeof path === "string") return path;
  if (/^bash$/i.test(bare)) return bound(String(arg.command ?? ""));
  return bound(JSON.stringify(input ?? null));
}

/** One completed message → its labelled line bodies (a body may span lines), or none for what
 * does not print. Deltas are best-effort live progress; a completed message is authoritative, and
 * a log line is atomic — so content prints once, at `message_end`. */
export function renderMessage(message: EngineMessage): string[] {
  const role = (message as { role?: string }).role;
  if (role === "user") {
    const content = (message as UserMessage).content;
    if (typeof content === "string") return [`[prompt] ${content}`];
    // `image` parts are content, not reasoning.
    return content.filter((part) => part.type === "text").map((part) => `[prompt] ${part.text}`);
  }
  if (role === "assistant") {
    return (message as AssistantMessage).content.map((block) => {
      if (block.type === "text") return `[text] ${block.text}`;
      if (block.type === "thinking") return `[thinking] ${block.thinking}`;
      return `[${printedToolName(block.name)}] ${renderToolInput(block.name, block.arguments)}`;
    });
  }
  if (role === "toolResult") {
    const result = message as ToolResultMessage;
    // A Working tool's result is output, never printed (ADR-0023's boundary), and an MCP tool's is
    // the same (ADR-0079).
    if (!result.toolName.startsWith(MENU_TOOL_PREFIX)) return [];
    // A Menu pick's answer is jr2's own text, the one the model read back from the call: its
    // receipt, its outstanding answer with the post-push paragraph, a refusal. Printed as the model
    // received it, under the inputs' bound cut in the middle, and scrubbed no more than the rest of
    // this print: what an Effector returns is scrubbed of the secrets it holds in the forms it sent
    // and in common encodings (ADR-0068), and not of what that scrub does not catch; a `command`
    // Effect's output prints with any Held value an upstream echoed into it (ADR-0023 states the
    // residual; ADR-0059). What the model reads does not change; only the log keeps it too.
    const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    return [`[${printedToolName(result.toolName)} ${result.isError ? "error" : "answer"}] ${boundAnswer(text)}`];
  }
  return []; // anything custom: never printed.
}

/**
 * The Compaction line (ADR-0036) — the one mechanic a reader must see. A turn that summarized 120
 * tool calls away is not an agent that forgot what it read at step 20, and without this line the
 * two are indistinguishable in the pod log. Facts only, and only here: pi has no Compaction and no
 * event for one, so this renderer has a CALLER (`turn.ts`) instead of a subscription — the
 * `renderEchoEvent` shape. The cut itself is the engine part's compaction entry; this is its
 * projection, never the record.
 *
 * The two numbers are measured differently on purpose (`compaction.ts` says why): before is the
 * provider's own count, after is an estimate of what remains.
 */
export function renderCompaction(tokensBefore: number, tokensAfter: number, contextWindow: number): string {
  return `[compacted] context ${tokensBefore} → ~${tokensAfter} tokens (window ${contextWindow})`;
}

/**
 * The thinking level line (ADR-0023, ADR-0018): a model that has no level of the name the Turn asked
 * for ran at another one, and the reader sees which. A mechanic line, like `[compacted]`: printed
 * once a Submission, never on the wire, never in the history. The words name no engine. `ran` says
 * who chose the level: the Harness (it clamped the level it sent, or its request sent the
 * provider's word for the level), the provider (its answer named the level), or nobody that the
 * Harness knows.
 */
export function renderThinkingLevel(model: Model<Api>, asked: string, ran: RanAt | undefined): string {
  const head = `[thinking level] ${model.provider}/${model.id} has no level "${asked}"`;
  if (ran?.by === "clamp") return `${head}; the Harness sent "${ran.level}"`;
  if (ran?.by === "request") return `${head}; the Harness sent effort "${ran.level}"`;
  if (ran?.by === "answer") return `${head}; the provider chose "${ran.level}"`;
  return `${head}; the provider chose the level`;
}

/** A conversation line's one shape: the Agent name, the Instance ID, then a labelled body that may
 * span lines (ADR-0023). Every writer goes through here, so the format has exactly one definition.
 * The Instance ID tells apart the conversations of one Agent that share a pod log: the Instance
 * Harness hosts the Menu-only Agents of every run. */
export function printLines(out: PrinterOut, agentName: string, instanceId: string, bodies: string[]): void {
  for (const body of bodies) {
    out.keep?.(body);
    for (const line of body.split("\n")) out.write(`[${agentName}] [${instanceId}] ${line}\n`);
  }
}

/** Subscribe the conversation printer to the engine's event stream. Returns the unsubscribe. */
export function attachPrinter(
  source: PrinterSource,
  agentName: string,
  instanceId: string,
  out: PrinterOut = process.stdout,
): () => void {
  return source.subscribe((event) => {
    if (event.type !== "message_end") return;
    printLines(out, agentName, instanceId, renderMessage(event.message));
  });
}

// ---- The run narrative (ADR-0023's echo) -------------------------------------------------------

/** An xstate state value, compact: a leaf is its key, nesting joins with `.`, parallel regions
 * with `, ` — `working.reviewing`, not a JSON tree. The narrative says where the run IS. */
function compactValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    return Object.entries(value)
      .map(([key, child]) => `${key}.${compactValue(child)}`)
      .join(", ");
  }
  return JSON.stringify(value ?? null);
}

/** A payload beside its label, or nothing for an empty one — `approve` says it alone. */
function payloadSuffix(payload: Record<string, unknown> | undefined): string {
  if (!payload || Object.keys(payload).length === 0) return "";
  return ` ${bound(JSON.stringify(payload))}`;
}

/** Where the run stands, root + child machines on one line: a root's value alone says almost
 * nothing (the work happens in children), so each child appends as `id: value` — e.g.
 * `running · body: reviewing`. */
function compactStatus(value: unknown, children: unknown): string {
  const parts = [compactValue(value)];
  for (const child of Array.isArray(children) ? children : []) {
    const c = (child ?? {}) as { id?: unknown; value?: unknown; children?: unknown };
    if (typeof c.id !== "string") continue;
    parts.push(`${c.id}: ${compactStatus(c.value, c.children)}`);
  }
  return parts.join(" · ");
}

/**
 * One structured feed event → its narrative lines, in the conversation's own idiom: a label per
 * line, no ANSI, payloads under the same bound as tool inputs. Run-scoped events carry the `run`
 * label; Turn markers carry the Agent's name, so a remote decisioner's admission and pick sit
 * beside its Agent's lines. They carry no Instance ID: the conversation a marker stands for prints
 * in another log (ADR-0023). Taken defensively (the payload is wire data): an event this
 * renderer does not recognize prints nothing — the log is a courtesy view, never a validator.
 */
export function renderEchoEvent(event: EchoEvent | unknown): string[] {
  const e = (event ?? {}) as Partial<Record<string, unknown>>;
  const label = (name: string, body: string): string[] => body.split("\n").map((line) => `[${name}] ${line}`);
  if (e.kind === "status") {
    // Terminal statuses (`done`, `failed`, `error`, `cancelled`) ARE the narrative line; while the run is
    // active, where it stands is.
    const body = e.status === "active" && e.value !== undefined ? compactStatus(e.value, e.children) : String(e.status);
    return label("run", `[status] ${body}`);
  }
  if (e.kind === "emit") {
    const { type, ...payload } = (e.event ?? {}) as { type?: unknown } & Record<string, unknown>;
    if (typeof type !== "string" || !type) return [];
    return label("run", `[emit] ${type}${payloadSuffix(payload)}`);
  }
  if (e.kind === "admission" && typeof e.agent === "string") {
    return label(e.agent, `[admitted] ${bound(String(e.prompt ?? ""))}`);
  }
  if (e.kind === "pick" && typeof e.agent === "string" && typeof e.event === "string") {
    return label(e.agent, `[pick] ${e.event}${payloadSuffix(e.payload as Record<string, unknown> | undefined)}`);
  }
  return [];
}
