// The rules of a Turn that do not depend on who makes the model requests (ADR-0027, ADR-0086): the
// Turn of the engine in this Harness (`turn.ts`) and the Turn of a guest harness (`claude-turn.ts`)
// both use them, so a Turn does the same for the Orchestrator either way.
//
//   - the surface read at the Turn's start, and the Turn that was over before it started (ADR-0026);
//   - the Turn's prompt: the Frame's prompt, then the Turn part, which the model reads last (ADR-0062);
//   - the Agent's MCP tools of the conversation (ADR-0079);
//   - the Runaway watch (ADR-0035);
//   - a Menu item whose pick a stopping Harness can cut (ADR-0031).

import { briefedPrompt, turnPart } from "./briefing.ts";
import { TurnOverError } from "./conversation.ts";
import type { McpConversation } from "../mcp/mcp.ts";
import { menuToolName } from "./menu-tools.ts";
import { readMenu, type MenuItem, type MenuOptions, type MenuRead } from "./menu.ts";
import { mcpServersFor, type HarnessSpec, type ResolvedDefinition } from "../wire/spec.ts";
import type { AdmissionRequest } from "@jr2/agent-protocol/wire";

/** The step budget (ADR-0035): the unconditional backstop on tool calls per Submission. Healthy
 * turns peaked at 53 on a trivial task, and an honest live bug-hunt burned 161 steps — the bound
 * sits above real investigation. It bounds STEPS, not context: a long turn can still exhaust its
 * window first (compaction's seat, not this one). */
export const STEP_BUDGET = 256;
/** K consecutive byte-identical tool calls (same name, same JSON arguments) — the early exit.
 * Healthy max observed: 2. */
export const IDENTICAL_CALL_LIMIT = 4;

/**
 * The Runaway watch of one conversation (ADR-0035), reset when each Submission starts. A step is a
 * tool call. K consecutive identical calls is the early exit, the step budget the unconditional
 * backstop. Identity is the name and the JSON of the arguments as the model wrote them, so
 * byte-identical provider frames compare equal. An outstanding pick's answer is the world moving: the
 * same call again is a new question, so the streak starts over (`answered`).
 */
export class RunawayWatch {
  steps = 0;
  streak = 0;
  signature = "";
  /** Why the watch tripped, or "" while it has not. */
  tripped = "";
  readonly stepBudget: number;
  readonly identicalCallLimit: number;

  constructor(bounds: { stepBudget?: number; identicalCallLimit?: number } = {}) {
    this.stepBudget = bounds.stepBudget ?? STEP_BUDGET;
    this.identicalCallLimit = bounds.identicalCallLimit ?? IDENTICAL_CALL_LIMIT;
  }

  /** A new Submission: a fresh budget. */
  reset(): void {
    this.steps = 0;
    this.answered();
    this.tripped = "";
  }

  /** An outstanding pick was answered: the identical-call streak starts over. */
  answered(): void {
    this.streak = 0;
    this.signature = "";
  }

  /** Trip for another bound of the Turn (what a guest harness's Turn keeps, `claude-turn.ts`). The
   * first reason stays. */
  trip(reason: string): string {
    this.tripped ||= reason;
    return this.tripped;
  }

  /** Count one tool call. The reason when this call trips the watch, else "". */
  count(name: string, args: unknown): string {
    this.steps += 1;
    const signature = `${name} ${JSON.stringify(args)}`;
    this.streak = signature === this.signature ? this.streak + 1 : 1;
    this.signature = signature;
    if (this.streak >= this.identicalCallLimit) {
      this.tripped = `repeated an identical tool call ${this.identicalCallLimit} times`;
    } else if (this.steps > this.stepBudget) {
      this.tripped = `exceeded ${this.stepBudget} steps`;
    }
    return this.tripped;
  }
}

/**
 * The surface at a Turn's start. A Turn that cannot see its Menu settles `failed` — the throw
 * propagates to the pump. The signal rides along so an abort landing mid read cancels it: promotion of
 * the next admission (the ADR-0024 hot path) must not park behind a retry ladder. A Turn reads it
 * BEFORE anything else, so a Turn that is over leaves nothing behind: no model call, no history
 * entry (ADR-0026). That Turn throws `TurnOverError`.
 */
export async function readTurnSurface(
  menuOptions: MenuOptions,
  instanceId: string,
  signal: AbortSignal,
): Promise<MenuRead> {
  const read = await readMenu(menuOptions, instanceId, signal);
  if (!read) {
    throw new TurnOverError("the Turn was over before it started: its state exited, so the surface is gone (ADR-0026)");
  }
  return read;
}

/** The conversation's MCP part, as a Turn's deps give it (`TurnDeps.mcp`). */
export type TurnMcp = { conversation: McpConversation; servers: Pick<HarnessSpec, "mcp"> };

/**
 * The conversation's MCP tools (ADR-0079): read from the servers at its first Turn, and from its
 * record at every later one, so the tools are the same bytes to the conversation's end (ADR-0029).
 * A server that does not answer at the first Turn fails it here, before the model reads anything:
 * `<server> did not answer: <reason>`. No MCP part: none.
 */
export async function turnMcpTools(
  mcp: TurnMcp | undefined,
  submission: AdmissionRequest,
  cwd: string,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<McpConversation["tools"]>>> {
  if (!mcp) return [];
  const servers = mcpServersFor(submission.definition, mcp.servers);
  if ("fault" in servers) throw new Error(servers.fault);
  return mcp.conversation.tools(servers.servers, cwd, signal);
}

/**
 * The one user message a Turn sends: the Frame's prompt, then the Briefing's Turn part (ADR-0062).
 * The author's task reads first, and the Allowed picks last, where a model obeys them (ADR-0029,
 * measured). The Turn part holds the admission's notices, then those the surface read reserved, and
 * the slot's Steering messages, the admission's then the read's, each in its author's frame
 * (ADR-0002). `reserved` is the ids that the read reserved: the Turn acknowledges them once the
 * prompt is in the Turn.
 */
export function turnPrompt(
  submission: AdmissionRequest,
  read: MenuRead,
  definition: ResolvedDefinition,
  briefings: ReadonlyMap<string, string>,
): { prompt: string; reserved: string[] } {
  const notices = [...(submission.notices ?? []), ...read.notices.map((n) => n.notice)];
  const steering = [...(submission.steering ?? []), ...read.steering.map((m) => m.message)];
  const prompt = briefedPrompt(
    submission.message,
    turnPart({
      workspace: definition.workspace,
      cwd: definition.cwd,
      allowed: read.allowed,
      toolName: menuToolName,
      briefings,
      ...(notices.length > 0 ? { notices } : {}),
      ...(steering.length > 0 ? { steering } : {}),
    }),
  );
  return { prompt, reserved: [...read.notices.map((n) => n.id), ...read.steering.map((m) => m.id)] };
}

/**
 * A Menu item whose pick a stopping Harness can cut (ADR-0031): `cut` aborts the pick's requests —
 * the poll ends unanswered, so the Orchestrator does not count its answer as read — and the call
 * then never returns. The model gets no result for it, and the re-admission carries the answer.
 */
export function cutWith(item: MenuItem, cut: AbortSignal): MenuItem {
  return {
    ...item,
    pick: (params, signal) =>
      new Promise<string>((resolve, reject) => {
        item.pick(params, signal ? AbortSignal.any([signal, cut]) : cut).then(
          (text) => cut.aborted || resolve(text),
          (err: unknown) => cut.aborted || reject(err),
        );
      }),
  };
}
