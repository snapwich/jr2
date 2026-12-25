// The Turn of a guest harness (ADR-0086): Claude Code's `RunSubmission`, beside pi's (`turn.ts`). A
// guest harness makes its own model requests, so its Turn meets the Submission seam, not the engine
// seam. The Harness runs the Agent SDK; `claude` runs in the Sandbox, in the Turn's Worktree, and
// the SDK speaks to it over the guest agent's stream (`claude-process.ts`). What a Turn does for the
// Orchestrator does not change:
//
//   - The surface is read first, and a Turn that is over leaves nothing behind (`turn-rules.ts`).
//   - The Turn part is read last: the Frame's prompt, then `<jr2-turn>` (ADR-0062). After a Turn that
//     the PostToolBatch hook stopped, Claude Code puts its note of the stop after the next prompt.
//   - The Menu is the same Menu: a second presenter over `menu.ts` (`claude-menu.ts`), with the
//     Agent's MCP tools beside it (ADR-0079).
//   - Only the first pick of a model answer runs (ADR-0024). The Harness reads each model answer on
//     the stream, and refuses a second pick of one model answer (`stalePickResult`). After a pick that
//     ended the Turn, the Harness refuses each later call (`turnOverResult`). The PreToolUse hook
//     decides each call, in the order of the calls. The MCP server answers a refused Menu or MCP call
//     with the refusal, which the model reads as it is; the hook refuses a call of Claude Code's own
//     tools, which Claude Code frames as a hook error.
//   - The Runaway watch counts each Menu and MCP call where it reaches its SDK MCP server, and each
//     call of Claude Code's own tools that the stream shows (ADR-0035). The stream is the Sandbox's:
//     its messages are checked, and what the Turn keeps of it is bounded (`TURN_KEPT_BYTES`).
//   - A Turn ends with no interrupt (`Run.end`): a pick that ended the Turn, a trip, an abort and the
//     cut of a drain each refuse the later calls, and the PostToolBatch hook of that model answer
//     stops `claude` (`continue: false`); a subagent's hook stops the subagent in the same way. So the
//     session keeps each result as it was, and the next Submission reads it. An interrupt replaces
//     the result of a call in flight with a text that says that the user rejected it, so the Harness
//     interrupts only a `claude` that did not stop within the grace.
//   - The query's first result ends the Turn for the stream: a later message is not the Turn's, and a
//     `claude` that does not exit within the grace is ended. The background tasks and the `Workflow`
//     tool are off (`BACKGROUND_OFF`, `claudeToolsOff`), so no task of the Turn runs after the model
//     stops. A success result that comes before the model answered the prompt is not the Turn's end:
//     a resumed `claude` sends one for a task that an earlier end stopped.
//   - Steering, notices and a change of the Allowed picks reach the model at a step boundary
//     (ADR-0002, ADR-0029): the PostToolBatch hook, once after all the calls of a model answer, adds
//     them as its additional context, which Claude Code sends as the last message of its next request,
//     with only its own note of the tokens that are left (`<total_tokens>`) after jr2's text.
//     A model answer with no tool call is the model stopping: the Stop hook adds them, and Claude Code
//     goes on (the ask-again rule, ADR-0016).
//   - The Turn ends with a Settlement, whose usage `proxy` counted (`guest-turns.ts`, ADR-0059).
//
// The model is at `https://model.jr2.internal`, with a token of this Turn alone; `proxy` admits only
// the Turn's models (`guest-models.ts`). jr2's settings go at the flag tier (`--model`, and the
// settings of the initialize request, which Claude Code applies as it applies `--settings`), so a
// settings file of the repo cannot change the model host or the model, or raise the effort; its
// `maxEffortLevel` can lower the effort (ADR-0086). Claude Code reads all of its
// setting sources and its own project context; the Briefing is appended to its system prompt.
//
// The record comes from the stream: the conversation prints and keeps as pi's does (ADR-0023), after a
// `[guest harness]` line that says the lines come from a program in the Sandbox.
//
// The session (`claude-session.ts`) is kept per conversation, and the next Submission resumes it. A
// `claude` that ends in the middle of a Turn is resumed once in the same Turn, with the text that the
// machine restarted; a second end fails the Submission (ADR-0016, ADR-0061).

import { logLine, logParts } from "@jr2/agent-protocol/log-line";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import {
  query,
  type EffortLevel,
  type HookCallbackMatcher,
  type HookEvent,
  type HookJSONOutput,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk/core";
import { between, ToldPicks } from "../turn/between-steps.ts";
import { briefedPrompt, standingBriefing, turnPart, type StandingBriefing } from "../turn/briefing.ts";
import type { ChildPolicy } from "../guest/children.ts";
import { checkedArguments, claudeMcpServers, type CallResult, type CallWatch } from "./claude-menu.ts";
import { checkClaudeVersion, claudeSpawner, END_GRACE_MS, type GuestClaudeProcess } from "./claude-process.ts";
import { CLAUDE_ENGINE_DIR, claudeConfigDir, ClaudeSession, projectDirName } from "./claude-session.ts";
import {
  ProviderError,
  RunawayError,
  TURN_OVER,
  type RunSubmission,
  type SubmissionSeat,
} from "../turn/conversation.ts";
import type { EngineTool } from "../engine/engine.ts";
import { admittedModelIds, guestCatalogOf, guestModelsFor, type GuestModels } from "./guest-models.ts";
import {
  GuestTurnRefused,
  newGuestTurn,
  priceGuestUsage,
  type GuestTurnFailed,
  type GuestTurns,
} from "./guest-turns.ts";
import type { ConversationKeeper } from "../turn/keep.ts";
import { mcpTools } from "../mcp/mcp-tools.ts";
import { MENU_TOOL_PREFIX, menuToolName, menuTools } from "../turn/menu-tools.ts";
import {
  ackNotices,
  briefingsOf,
  cutPickResult,
  stalePickResult,
  turnOverResult,
  unrunResult,
  type MenuItem,
  type MenuOptions,
  type MenuReach,
} from "../turn/menu.ts";
import { printLines, renderMessage, type PrinterOut } from "../turn/printer.ts";
import { modelTargetOf, standInOf } from "../provider/proxy-reach.ts";
import { PROVIDER_LIMIT, resolveModel } from "../provider/provider.ts";
import type { EngineSeat } from "../engine/record.ts";
import { resolveDefinition, type ResolvedDefinition } from "../wire/spec.ts";
import { type ThinkingLevel } from "@jr2/agent-protocol/wire";
import { readTurnSurface, RunawayWatch, turnMcpTools, turnPrompt, type TurnMcp } from "../turn/turn-rules.ts";
import type { HistoryMessage } from "@jr2/agent-protocol/wire";

/** The name of `proxy`'s route for the model calls of a guest harness (ADR-0086). `.internal` is the
 * top-level domain for private use: the name resolves nowhere else. */
export const GUEST_MODEL_URL = "https://model.jr2.internal";

/**
 * Why `claude` stopped, when the Turn ended in the middle of a model answer's calls (ADR-0086): the
 * PostToolBatch hook's `stopReason`. Claude Code keeps it in the session as a system message
 * `PostToolBatch hook stopped continuation: <reason>`, and the model reads it in the next Submission,
 * after that Submission's prompt. So it speaks of the Turn before that prompt, and is true for each
 * end: a pick that ended the Turn, a trip of the Runaway watch, an abort and the cut of a drain.
 */
export const TURN_ENDED_REASON = "Your previous turn ended.";

/** The text of a Turn whose `claude` ended in its middle, and that the Harness resumes (ADR-0061). */
export const CLAUDE_RESTARTED =
  "The machine restarted in the middle of your Turn, so the work of your last steps may be lost. Check what is done, then continue.";

/** What the held Settlement of a Turn waits more than the grace and the withdraw: the time of the
 * Harness's own steps between them (timers, the event loop). */
export const SETTLE_HOLD_MARGIN_MS = 5_000;

/**
 * The longest time that the Settlement of a swept or cut Turn waits for the Turn's usage
 * (`SubmissionSeat.holdSettlement`): 20 s with the defaults. A sweep or a cut ends the Turn, and the
 * guest harness gets the grace (`graceMs`) to stop at the step boundary. Then the Turn withdraws its
 * token, and the withdraw takes at most `withdrawMs`, with the drain of `proxy` in it. The hold is
 * longer than the two together, so the Settlement carries what the Turn spent.
 */
export function settleHoldMs(graceMs: number, withdrawMs: number): number {
  return graceMs + withdrawMs + SETTLE_HOLD_MARGIN_MS;
}

/** What one conversation's Claude Code Turn needs (`TurnDeps`'s part that applies). */
export type ClaudeTurnDeps = {
  models: Models;
  menu: MenuReach & Partial<Omit<MenuOptions, keyof MenuReach | "slot">>;
  /** The domain: `claude` runs there, through the guest agent (ADR-0076). */
  children: ChildPolicy;
  /** `proxy`'s loopback route for the Turns of a guest harness. */
  guestTurns: GuestTurns;
  mcp?: TurnMcp;
  agentName: string;
  instanceId: string;
  appendMessage: (message: HistoryMessage) => void;
  /** Where the session's id and the copy of its file are kept (`claude-session.ts`). Omitted, the id
   * lives in memory and no copy is kept. */
  engineSeat?: EngineSeat;
  printerOut?: PrinterOut;
  keep?: Pick<ConversationKeeper, "add" | "kick" | "slot">;
  standing?: StandingBriefing;
  /** ADR-0035's bounds: seams for the tests alone, as `TurnDeps`'s. */
  stepBudget?: number;
  identicalCallLimit?: number;
  /** How long a process has after SIGTERM, and after the Turn's end, before it is killed. A test
   * shortens it. */
  endGraceMs?: number;
  /** Where the Harness's own lines go. Default `console.error` (the pod log). */
  log?: (line: string) => void;
};

/**
 * The `thinkingLevel` Dial as Claude Code's effort (ADR-0086): Claude Code's effort has no level that
 * turns thinking off, so `off`, `minimal` and `low` run at `low`, and `xhigh` at `max`.
 */
export function effortOf(level: ThinkingLevel | undefined): EffortLevel {
  if (level === "medium") return "medium";
  if (level === "high") return "high";
  if (level === "xhigh") return "max";
  return "low";
}

/**
 * The tools that a guest harness does not get (ADR-0086). `AskUserQuestion` and `EnterPlanMode` wait
 * for a person, and no person answers them. `ScheduleWakeup`, `CronCreate`, `CronDelete`, `CronList`,
 * `Monitor` and `Workflow` do their work in the session after the Turn ends, and nothing resumes the
 * session then (`Workflow` runs in the background also with `BACKGROUND_OFF`, claude 2.1.346).
 * `WebSearch` runs on Anthropic's servers, where the Egress list does not apply. With
 * `workspace: "read"`, the tools that write files are off too (ADR-0028); `Bash` stays.
 */
export function claudeToolsOff(workspace: ResolvedDefinition["workspace"]): string[] {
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
  if (workspace === "read") off.push("Edit", "Write", "NotebookEdit");
  return off;
}

/** The variables that turn off the calls beside the model's calls: telemetry, error reports,
 * updates, the feedback survey (ADR-0086). */
const QUIET_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
};

/**
 * The variables of `claude` (read from the program, 2.1.346) that send its model calls to another
 * provider, through a socket, or with another credential. A switch is off at "0", and a value is off
 * when it is empty. The spawn env of `claude` holds each one with its off value, and jr2's settings at
 * the flag tier hold them too: Claude Code applies the `env` of each settings source to its own env,
 * and the flag tier is above the user, project and local tiers, so a settings file cannot turn one on.
 * A test of the program showed it: a project's `CLAUDE_CODE_USE_BEDROCK: "1"` sends the calls to AWS,
 * and the flag tier's "0" sends them to `ANTHROPIC_BASE_URL` again. A bump of the program reads this
 * list again.
 */
export const ROUTE_OFF: Readonly<Record<string, string>> = {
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

/**
 * The variables of `claude` (read from the program, 2.1.346) that change the `thinkingLevel` Dial
 * when a settings file sets them: the effort (`CLAUDE_CODE_EFFORT_LEVEL`, which `claudeModelEnv` sets
 * to the Dial's effort), thinking off, adaptive thinking off, a budget of thinking tokens,
 * interleaved thinking off, and an extra body of each request (`CLAUDE_CODE_EXTRA_BODY`, which can
 * set `output_config.effort` or `thinking`, and which `maxEffortLevel` does not clamp). Each is at
 * its off value, at the flag tier and in the spawn env, as `ROUTE_OFF`'s are. A test of the program
 * showed it: a project's `CLAUDE_CODE_EFFORT_LEVEL: "max"` sends effort `max` where `--effort` says
 * `low`, a project's `CLAUDE_CODE_DISABLE_THINKING: "1"` takes thinking out of each request, and a
 * project's `CLAUDE_CODE_EXTRA_BODY` puts its fields in each request; the flag tier's values give
 * the Dial again. A `maxEffortLevel` of a settings file can still lower the effort (ADR-0086).
 */
export const THINKING_DIAL_OFF: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_THINKING: "0",
  CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: "0",
  MAX_THINKING_TOKENS: "",
  DISABLE_INTERLEAVED_THINKING: "0",
  CLAUDE_CODE_EXTRA_BODY: "",
};

/**
 * Claude Code's background tasks are off (ADR-0086): `Bash` and `Agent` have no `run_in_background`,
 * and a subagent runs in the call of its `Agent` tool. A background task runs after the model stops,
 * and `claude` does not exit while one runs: when the task ends, it starts a turn of its own, on a
 * token that the Turn withdrew (claude 2.1.346, measured with a fake Messages server). With the
 * variable `1` at the flag tier, a settings file cannot turn them on. The variable does not stop the
 * `Workflow` tool, which `claudeToolsOff` turns off.
 */
export const BACKGROUND_OFF: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
};

/** A variable of the Sandbox's env that chooses another main model: the spawn env does not hold
 * it. The flag `--model` chooses the main model, and wins over it in a settings file too (claude
 * 2.1.346). */
const MODEL_ENV = ["ANTHROPIC_MODEL"];

/**
 * The model of each subagent, by `extraModels` (ADR-0086). With `"none"`, each subagent runs on the
 * Turn's model. Else no model is forced: Claude Code chooses the model of each subagent, by the
 * alias that its definition names, and the alias variables choose the id. Empty is "not set", and
 * "0" is off. A test of the program showed it (claude 2.1.346): a project's
 * `CLAUDE_CODE_SUBAGENT_MODEL` moves each subagent whose definition names no model to the model that
 * it names, and with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1"` each subagent; these values at the flag
 * tier move them back.
 */
function subagentModelEnv(models: GuestModels, extra: "cheaper" | "none" | object): Record<string, string> {
  return extra === "none"
    ? { CLAUDE_CODE_SUBAGENT_MODEL: models.main.id, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" }
    : { CLAUDE_CODE_SUBAGENT_MODEL: "", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "0" };
}

/**
 * jr2's variables for `claude` (ADR-0086): the model host and the Turn's token, the model of each
 * alias, the subagents' model (`subagentModelEnv`), the Dial's effort with each variable that changes
 * the Dial off (`THINKING_DIAL_OFF`), the background tasks off (`BACKGROUND_OFF`), each other route of
 * the model calls off (`ROUTE_OFF`), and the calls beside the model's calls turned off. These go in
 * the spawn env and in the flag tier's settings, so the repo's settings cannot change them.
 * `ANTHROPIC_SMALL_FAST_MODEL` chooses the model of Claude Code's own small calls (the answer of a
 * `WebFetch`): empty, the haiku alias chooses it. A project's value moves those calls to the model
 * that it names, and the flag tier's empty value moves them back (claude 2.1.346).
 */
export function claudeModelEnv(
  token: string,
  models: GuestModels,
  extra: "cheaper" | "none" | object,
  effort: EffortLevel,
  baseUrl: string = GUEST_MODEL_URL,
): Record<string, string> {
  return {
    CLAUDE_CODE_EFFORT_LEVEL: effort,
    ...THINKING_DIAL_OFF,
    ...BACKGROUND_OFF,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: token,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: models.haiku.id,
    ANTHROPIC_DEFAULT_SONNET_MODEL: models.sonnet.id,
    ANTHROPIC_DEFAULT_OPUS_MODEL: models.opus.id,
    ANTHROPIC_DEFAULT_FABLE_MODEL: models.fable.id,
    ANTHROPIC_SMALL_FAST_MODEL: "",
    ...subagentModelEnv(models, extra),
    ...ROUTE_OFF,
    ...QUIET_ENV,
  };
}

/** What one launch of `claude` is made from. */
export type ClaudeLaunch = {
  /** The Turn's token: `claude`'s API key. */
  token: string;
  guest: GuestModels;
  extraModels: "cheaper" | "none" | object;
  definition: ResolvedDefinition;
  /** The domain's env (`ChildPolicy.env`): the Sandbox's start env with jr2's changes. */
  baseEnv: Readonly<Record<string, string>>;
  /** The image user's home in the Sandbox. */
  home: string;
  /** The conversation's project folder (`projectDirName`). */
  projectDir: string;
  mcpServers: Options["mcpServers"];
  hooks: Options["hooks"];
  /** The instructions and the Briefing's standing part: appended to Claude Code's system prompt. */
  briefing: string;
  /** The model host. Default {@link GUEST_MODEL_URL}; the live check of the tests gives its own. */
  baseUrl?: string;
  /** The program. Default `claude`, on the Sandbox's PATH. */
  executable?: string;
};

/**
 * The Agent SDK's options for one launch of `claude` (ADR-0086). The env is the domain's, with each
 * variable that would send the model calls elsewhere or change a Dial off, with jr2's model variables
 * and Claude Code's config and project folders; never this process's env. jr2's settings go at the
 * flag tier: `--model`, `--effort`, the tools that are off, and the settings of the initialize request (`settingsDelivery`),
 * which Claude Code applies as it applies `--settings`, off the command line. Claude Code reads each of
 * its setting sources, and only jr2's MCP servers (`--strict-mcp-config`).
 */
export function claudeOptions(launch: ClaudeLaunch, resume?: string): Options {
  const effort = effortOf(launch.definition.thinkingLevel);
  const modelEnv = claudeModelEnv(launch.token, launch.guest, launch.extraModels, effort, launch.baseUrl);
  const env: Record<string, string> = { ...launch.baseEnv };
  for (const name of MODEL_ENV) delete env[name];
  Object.assign(env, modelEnv, {
    // Claude Code reads these two only from its env, and the project folder only with the config
    // folder set (ADR-0086).
    CLAUDE_CONFIG_DIR: claudeConfigDir(launch.home),
    CLAUDE_CODE_PROJECT_DIR_NAME: launch.projectDir,
  });
  return {
    pathToClaudeCodeExecutable: launch.executable ?? "claude",
    cwd: launch.definition.cwd,
    env,
    model: launch.guest.main.id,
    effort,
    settingSources: ["user", "project", "local"],
    strictMcpConfig: true,
    ...(launch.mcpServers ? { mcpServers: launch.mcpServers } : {}),
    systemPrompt: { type: "preset", preset: "claude_code", append: launch.briefing },
    disallowedTools: claudeToolsOff(launch.definition.workspace),
    // `skipWebFetchPreflight`: `WebFetch` asks `api.anthropic.com` about each domain before it fetches,
    // a call beside the model's calls that `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` does not turn off.
    // Without it, `WebFetch` fails for each URL where the Egress list does not hold that host.
    // `apiKeyHelper` empty: no settings file runs a command for the key of the model calls. With a
    // helper, claude 2.1.346 sends the helper's value as a bearer token beside the Turn's token. With
    // this empty value, it runs no helper. `fastMode` off: jr2 has no Dial for Claude Code's fast mode,
    // which asks for a faster model at a higher price, so a settings file does not turn it on (`proxy`
    // also refuses a request with `speed: "fast"`). `modelOverrides` names each model of the Turn as
    // itself: with a `modelOverrides` of a settings file, claude 2.1.353 sends the other id in place of
    // the model, `proxy` refuses that request, and each Turn fails. Claude Code merges this map across
    // the tiers by key, so an empty map here pins nothing (both checked against claude 2.1.353).
    settings: {
      env: modelEnv,
      skipWebFetchPreflight: true,
      apiKeyHelper: "",
      fastMode: false,
      modelOverrides: Object.fromEntries(admittedModelIds(launch.guest).map((id) => [id, id])),
    },
    settingsDelivery: "initialize",
    ...(launch.hooks ? { hooks: launch.hooks } : {}),
    // No person answers a permission prompt in a Sandbox: each call that Claude Code would ask about
    // runs, as the Turn's rules (the PreToolUse hook) let it.
    canUseTool: async () => ({ behavior: "allow" }),
    stderr: () => undefined,
    ...(resume !== undefined ? { resume } : {}),
  };
}

/** The Stand-in of a provider's key, as the Harness holds it (ADR-0059): the value that pi resolves for
 * the provider, when it is a Stand-in. A provider with no key has none. */
async function standInFor(models: Models, model: Model<Api>): Promise<string | undefined> {
  try {
    const auth = await models.getAuth(model);
    const key = (auth as { auth?: { apiKey?: unknown } } | undefined)?.auth?.apiKey;
    return typeof key === "string" && key.startsWith(standInOf("")) ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The checks of `claude --version`, by Sandbox: one each, and only a version that passed is kept. */
const versions = new WeakMap<ChildPolicy, Promise<string>>();

/**
 * The version of `claude` in the Sandbox of `children`. The Turns of the Sandbox share one check, so
 * the check runs with no Turn's signal (only its own time limit): the abort of one Turn does not end
 * the check of another. Each Turn stops waiting at its own abort.
 */
export function claudeVersionIn(children: ChildPolicy, cwd: string, signal: AbortSignal): Promise<string> {
  let check = versions.get(children);
  if (!check) {
    check = checkClaudeVersion(children, cwd);
    versions.set(children, check);
    check.catch(() => versions.delete(children));
  }
  return untilAborted(check, signal);
}

/** `promise`, or a rejection at the abort of `signal`, the first of the two. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("the run aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("the run aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * The most bytes of the record that the Harness keeps for one Turn of a guest harness: the printed
 * conversation's lines that come from the stream and the MCP servers, and the history's model
 * answers. The stream is the Sandbox's, and Workspace code can write into it (H-6), so a Turn above
 * this fails as a Runaway (ADR-0035). The bound is on what the Harness keeps, never on what passes
 * through. Measured on 1,879 Turns of Claude Code sessions (2026-12-20): the largest Turn kept 178 KB
 * of model text, thinking and tool call arguments, and the largest whole session 2.1 MB; so 8 MiB is
 * far above a legal Turn.
 */
export const TURN_KEPT_BYTES = 8 * 1024 * 1024;

/**
 * The most entries that the Harness keeps for one Turn: the tool calls that the stream showed, the
 * decisions of the hooks and the MCP servers, and the first pick of each model answer. The step
 * budget (256, ADR-0035) bounds the calls of a live Turn that the watch counts; a hook's call of a
 * Sandbox can name an id that no call had. A Turn above this fails as a Runaway.
 */
export const TURN_KEPT_ENTRIES = 4096;

/** The longest failure text of a result that the Turn keeps: the text is the Sandbox's. */
const FAILURE_TEXT_BYTES = 4096;

/** How many turns of the event loop a hook waits for the stream to show its call (`shown`). */
const SHOWN_ROUNDS = 200;

/** A content block of a model answer, as the stream gives it. */
type Block = { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The blocks of a model answer, each with only the fields of the right type; undefined when
 * `content` is no list. The stream is the Sandbox's (L-4): a field of a wrong type is dropped. */
function blocksOf(content: unknown): Block[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const blocks: Block[] = [];
  for (const b of content as unknown[]) {
    if (!isRecord(b) || typeof b.type !== "string") continue;
    const block: Block = { type: b.type };
    for (const key of ["text", "thinking", "id", "name"] as const) {
      if (typeof b[key] === "string") block[key] = b[key];
    }
    if (b.input !== undefined) block.input = b.input;
    blocks.push(block);
  }
  return blocks;
}

/** A Claude Code `query` of one Turn. `end`: the Turn ended, so `claude` stops at the step boundary of
 * its model answer (the PostToolBatch hook), and one that has not stopped after the grace is
 * interrupted and ended. */
type Run = { end: () => void };

/** What the PostToolBatch hook answers after the Turn ended: `claude` stops, with no interrupt. */
const STOP_OUTPUT: HookJSONOutput = { continue: false, stopReason: TURN_ENDED_REASON };

/**
 * A Menu item of a guest harness's Turn (ADR-0086). The Turn's abort and the cut of a drain end its
 * pick, as they end pi's (`turn.ts`), so the pick answers in words that are true: an abort gives
 * `menu.ts`'s answer, and the cut gives `cutPickResult` (ADR-0031). Claude Code keeps that answer in
 * its session, which the Harness does not edit, so the Turn that was cut answers the cut call itself,
 * before `claude` stops.
 */
function endedBy(item: MenuItem, run: AbortSignal, cut: AbortSignal | undefined): MenuItem {
  const cutAnswer = () => cutPickResult(menuToolName(item.name));
  return {
    ...item,
    pick: async (params, signal) => {
      const ends = [run, ...(cut ? [cut] : []), ...(signal ? [signal] : [])];
      try {
        const text = await item.pick(params, AbortSignal.any(ends));
        return cut?.aborted ? cutAnswer() : text;
      } catch (err) {
        if (cut?.aborted) return cutAnswer();
        throw err;
      }
    },
  };
}

/** An MCP tool of the Agent in a guest harness's Turn: the Turn's abort ends its call, as it ends
 * pi's. */
function abortedBy(tool: EngineTool, run: AbortSignal): EngineTool {
  return {
    ...tool,
    execute: (toolCallId, params, signal) =>
      tool.execute(toolCallId, params, signal ? AbortSignal.any([signal, run]) : run),
  };
}

/** `promise`, or nothing after `ms`, the first of the two. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([promise.catch(() => undefined), new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

/** Build the Claude Code Turn executor for one conversation (the `RunSubmission` its Conversation
 * pumps when its definition names the guest harness `claude-code`). */
export function runClaudeCodeSubmissionFor(deps: ClaudeTurnDeps): RunSubmission {
  const { children } = deps;
  const log = deps.log ?? ((line: string) => console.error(line));
  const base = deps.printerOut ?? process.stdout;
  const keep = deps.keep;
  const out: PrinterOut = keep ? { write: (chunk) => base.write(chunk), keep: (body) => keep.add(body) } : base;
  const print = (bodies: string[]) => printLines(out, deps.agentName, deps.instanceId, bodies);
  const standing = deps.standing ?? standingBriefing({});
  const graceMs = deps.endGraceMs ?? END_GRACE_MS;
  const home = children.env.HOME ?? "/home/jr2";
  const session = new ClaudeSession(
    deps.engineSeat?.dir(CLAUDE_ENGINE_DIR),
    projectDirName(deps.agentName, deps.instanceId),
    log,
    deps.engineSeat?.fault,
  );
  const told = new ToldPicks();
  const watch = new RunawayWatch(deps);

  /** Per Submission: what the Turn knows. Reset when each Submission starts. */
  const turn = {
    over: false,
    /** The running query, which each end of the Turn stops (`Run.end`). */
    run: undefined as Run | undefined,
    /** The newest model answer of the main conversation, by its id. */
    answer: "",
    /** The first pick of each model answer (ADR-0024). */
    picks: new Map<string, string>(),
    /** Each tool call that the stream showed: its name and its model answer. */
    calls: new Map<string, { name: string; answer: string }>(),
    /** The decision of each tool call, by its id: undefined (it runs) or the text that refuses it. */
    decisions: new Map<string, string | undefined>(),
    /** A stopping Harness cut the Turn while it waited on its pick's answer (ADR-0031). */
    cut: false,
    /** The result's failure, when the Turn ended in one. */
    failure: undefined as string | undefined,
    /** Notices and Steering messages of the prompt, to acknowledge once the model has read it. */
    reserved: [] as string[],
    briefings: new Map<string, string>() as ReadonlyMap<string, string>,
    signal: undefined as AbortSignal | undefined,
    /** The Turn's tools by name: the PreToolUse hook checks a call's arguments as the model wrote them. */
    tools: new Map<string, EngineTool>(),
    /** The stream of this process showed a model answer of the main conversation: `claude` read the
     * text that this process was given, so its session holds it. */
    read: false,
    /** Withdraw the Turn's token and report what it spent: once, at the first end of the Turn. */
    end: undefined as (() => Promise<void>) | undefined,
    /** The query gave its result: the Turn is over for the stream. Later messages are not the Turn's,
     * the hooks add nothing, and each call is refused. */
    closed: false,
    /** The bytes of the record that came from the Sandbox in this Turn (`TURN_KEPT_BYTES`). */
    kept: 0,
    /** The Turn's token: never in a log line or a failure text (M-7). */
    token: "",
    /** Why the stream of the last `claude` broke, when the Sandbox's bytes broke it and the process
     * did not end: a fault of what the Sandbox sent, not of the machine (C-3). */
    broke: undefined as string | undefined,
    /** How each `claude` of this Turn ended in the middle of it, as `exitWords` gives it. */
    ends: [] as string[],
  };
  /** Per Submission: the calls that run, and how many of them only poll a pick's answer (`turn.ts`'s
   * `work`): a stopping Harness cuts a Turn that waits only on a pick (ADR-0031). */
  const work = {
    /** The calls of Claude Code's own tools that run: from the PreToolUse hook to the PostToolUse one. */
    running: new Set<string>(),
    /** The Menu and MCP calls in flight in the SDK MCP servers: from the call to its result. */
    inflight: 0,
    polls: 0,
    seat: undefined as SubmissionSeat | undefined,
    report(): void {
      const n = this.running.size + this.inflight;
      this.seat?.waiting(n > 0 && n === this.polls);
    },
  };
  const live = (): boolean => !turn.over && !watch.tripped && !turn.cut && !turn.signal?.aborted && !turn.closed;

  /** The Turn's token, out of a text from the Sandbox before a log line or a failure holds it. */
  const scrub = (text: string): string => (turn.token ? text.split(turn.token).join("<the Turn's token>") : text);

  /** Count `bytes` of the record that came from the Sandbox. False when the Turn kept too much: the
   * watch trips (a Runaway, ADR-0035), and nothing more is kept. */
  const keepBytes = (bytes: number): boolean => {
    turn.kept += bytes;
    if (turn.kept <= TURN_KEPT_BYTES) return true;
    watch.trip(`kept more than ${TURN_KEPT_BYTES / (1024 * 1024)} MiB of model answers and tool calls in one Turn`);
    turn.run?.end();
    return false;
  };
  /** False, and the watch trips, when the Turn keeps more than `TURN_KEPT_ENTRIES` entries. */
  const roomForEntry = (): boolean => {
    if (turn.calls.size + turn.decisions.size + turn.picks.size < TURN_KEPT_ENTRIES) return true;
    watch.trip(`kept more than ${TURN_KEPT_ENTRIES} tool calls and decisions in one Turn`);
    turn.run?.end();
    return false;
  };
  /** Print and keep `bodies` that came from the Sandbox, within the Turn's bound. */
  const record = (bodies: string[]): boolean => {
    if (!keepBytes(bodies.reduce((n, b) => n + Buffer.byteLength(b), 0))) return false;
    print(bodies);
    return true;
  };

  const menuOptions: MenuOptions = {
    ...deps.menu,
    slot: "",
    toolName: menuToolName,
    onAllowed: (allowed) => told.heard(allowed),
    // A pick's answer ended the Turn: each later call is refused, and `claude` stops at the step
    // boundary of the model answer.
    onTurnOver: () => {
      turn.over = true;
      turn.run?.end();
    },
    onAnswered: () => watch.answered(),
    onPolling: (polling) => {
      work.polls += polling ? 1 : -1;
      work.report();
    },
  };

  /** What a step boundary adds, or nothing (`between`): printed and recorded as the user message that
   * it is, and its notices acknowledged, since the model reads it in its next request. */
  const step = async (stopped: boolean, hookSignal: AbortSignal): Promise<string | undefined> => {
    if (!live()) return undefined;
    // The run's signal, as pi's step boundary has, and the hook's own: Claude Code ends a hook that
    // it no longer waits for.
    const signal = turn.signal ? AbortSignal.any([turn.signal, hookSignal]) : hookSignal;
    const found = await between(menuOptions, deps.instanceId, told, signal, {
      stopped,
      briefings: turn.briefings,
    }).catch(() => undefined);
    if (found === undefined || !live()) return undefined;
    if (found.heard.length > 0) void ackNotices(menuOptions, deps.instanceId, found.heard);
    print([`[prompt] ${found.text}`]);
    deps.appendMessage({ role: "user", text: found.text });
    return found.text;
  };

  /** Why no call runs now, or undefined: the Turn is over, the watch tripped, or the run ended. */
  const ended = (): string | undefined => {
    if (turn.over) return turnOverResult();
    if (watch.tripped) return watch.tripped;
    if (turn.cut || turn.signal?.aborted || turn.closed) return unrunResult();
    return undefined;
  };

  /**
   * The Turn's rules for one tool call: undefined (it runs) or the text that refuses it. A call of a
   * Menu or MCP tool whose arguments do not pass is refused, as pi refuses it before its hook: it is
   * no pick, so it does not use up the first pick of its model answer. A call of a Menu tool that
   * runs is the first pick of its model answer (ADR-0024). Decided once for each call: the PreToolUse
   * hook decides, in the order of the calls, and the MCP server reads the decision.
   */
  const decide = (name: string, args: unknown, toolUseId: string | undefined): string | undefined => {
    // Keyed on the id and the name: the decision of one tool's call is never the decision of another
    // tool's call that names the same id (H-8).
    const key = toolUseId === undefined ? undefined : `${toolUseId}\0${name}`;
    if (key !== undefined && turn.decisions.has(key)) return turn.decisions.get(key);
    const refusal = rule(name, args, toolUseId);
    if (key !== undefined) {
      if (!roomForEntry()) return ended();
      turn.decisions.set(key, refusal);
      // A Menu or MCP call is in flight in its server (`served`), not from hook to hook.
      if (refusal === undefined && !turn.tools.has(name)) {
        work.running.add(toolUseId!);
        work.report();
      }
    }
    return refusal;
  };
  const rule = (name: string, args: unknown, toolUseId: string | undefined): string | undefined => {
    const over = ended();
    if (over !== undefined) return over;
    const tool = turn.tools.get(name);
    if (tool) {
      try {
        checkedArguments(tool, args ?? {});
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    if (name.startsWith(MENU_TOOL_PREFIX)) {
      // The model answer of the call that the stream showed with this id and this name; else the newest.
      const shownCall = toolUseId === undefined ? undefined : turn.calls.get(toolUseId);
      const answer = (shownCall?.name === name && shownCall.answer) || turn.answer;
      const first = turn.picks.get(answer);
      if (first !== undefined) return stalePickResult(first);
      if (!roomForEntry()) return ended();
      turn.picks.set(answer, name);
    }
    return undefined;
  };

  /**
   * Each Menu and MCP call that reaches the SDK MCP servers, whatever the stream showed (H-8): it is a
   * step of the Runaway watch while the Turn is live (ADR-0035), it is printed with its result
   * (ADR-0023), and it is in flight until its result. Then the Turn's rules decide it.
   */
  const served = (name: string, toolUseId: string | undefined, args: unknown): CallWatch => {
    const shown = live();
    if (shown && watch.count(name, args ?? {})) turn.run?.end();
    const printed =
      shown &&
      record(
        renderMessage({
          role: "assistant",
          content: [{ type: "toolCall", id: toolUseId ?? "", name, arguments: args ?? {} }],
        } as never),
      );
    const refusal = ended() ?? decide(name, args, toolUseId);
    if (refusal === undefined) {
      work.inflight += 1;
      work.report();
    }
    return {
      refusal,
      answered: (result: CallResult) => {
        if (refusal === undefined) {
          work.inflight -= 1;
          work.report();
        }
        // The answer of a printed call is printed, also after the pick that it answers ended the Turn.
        if (!printed || !name.startsWith(MENU_TOOL_PREFIX)) return;
        record(
          renderMessage({
            role: "toolResult",
            toolCallId: toolUseId ?? "",
            toolName: name,
            content: [
              { type: "text", text: result.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n") },
            ],
            isError: result.isError === true,
            timestamp: Date.now(),
          }),
        );
      },
    };
  };

  /** The hooks of each query. The guest harness waits for each one. */
  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
    // Before each tool call runs: the Turn's rules.
    PreToolUse: [
      {
        hooks: [
          async (input, toolUseId) => {
            const { tool_name: name, tool_input: args } = input as { tool_name: string; tool_input?: unknown };
            // The SDK can call this hook before the stream's model answer that holds the call reached
            // `heard`: the Turn waits for it, so the call is counted and its model answer known.
            if (toolUseId) await shown(toolUseId);
            // A Menu or MCP call: its server answers a refusal as the call's error result, which the
            // model reads as it is. The decision is made here, in the order of the calls.
            if (turn.tools.has(name)) {
              if (toolUseId) decide(name, args, toolUseId);
              return {};
            }
            // A call of Claude Code's own tools: the hook refuses it, and the model reads
            // `PreToolUse:<tool> hook error: <reason>`. Claude Code has no other way for its host to
            // refuse a call of its own tools.
            const refusal = decide(name, args, toolUseId);
            if (refusal === undefined) return {};
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: refusal,
              },
            };
          },
        ],
      },
    ],
    // After each call that ran: it no longer runs (a refused call never ran).
    PostToolUse: [{ hooks: [async (_input, id) => afterTool(id)] }],
    PostToolUseFailure: [{ hooks: [async (_input, id) => afterTool(id)] }],
    // After all the calls of a model answer, also refused ones: the step boundary. After the Turn
    // ended, `claude` stops here, and the results of the model answer stay in the session as they
    // were. A subagent stops here too: its `Agent` call then gives its result, and the model answer
    // of that call stops at its own step boundary. Otherwise a subagent's calls are no step of the
    // Turn's conversation.
    PostToolBatch: [
      {
        hooks: [
          async (input, _id, { signal }) => {
            if (!live()) return STOP_OUTPUT;
            if ((input as { agent_id?: string }).agent_id) return {};
            const text = await step(false, signal);
            if (!live()) return STOP_OUTPUT;
            return text === undefined
              ? {}
              : { hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: text } };
          },
        ],
      },
    ],
    // A model answer with no tool call: the model stops. The ask-again rule (ADR-0016). After the
    // Turn ended, nothing is added, and `claude` stops.
    Stop: [
      {
        hooks: [
          async (input, _id, { signal }) => {
            if ((input as { agent_id?: string }).agent_id) return {};
            const text = await step(true, signal);
            return text === undefined ? {} : { hookSpecificOutput: { hookEventName: "Stop", additionalContext: text } };
          },
        ],
      },
    ],
  };

  /** Wait, a bounded time, until the stream showed the tool call `id`: the SDK reads the stream and
   * the hooks from one pipe, in order, and gives the messages on through a queue. */
  async function shown(id: string): Promise<void> {
    for (let round = 0; round < SHOWN_ROUNDS && !turn.calls.has(id); round++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** After a tool call that ran: it no longer runs. */
  function afterTool(toolUseId: string | undefined): HookJSONOutput {
    if (toolUseId) {
      work.running.delete(toolUseId);
      work.report();
    }
    return {};
  }

  /**
   * One message of the stream: the record, the Runaway watch, the model answers. The stream is the
   * Sandbox's (L-4, C-1): a message whose fields do not fit is dropped, with no throw, and after the
   * Turn is no longer live nothing more is kept. The Menu and MCP calls are counted and printed in
   * their servers (`served`), not here.
   */
  const heard = (message: unknown): void => {
    if (!isRecord(message)) return;
    if (message.type === "system" && message.subtype === "init") {
      if (typeof message.session_id === "string") session.set(message.session_id);
      return;
    }
    if (message.type === "assistant") {
      const inner = message.message;
      const parent = message.parent_tool_use_id;
      if (!isRecord(inner) || typeof inner.id !== "string" || (parent !== null && typeof parent !== "string")) return;
      const blocks = blocksOf(inner.content);
      if (blocks === undefined || !live()) return;
      const main = parent === null;
      const answer = inner.id;
      if (main) turn.answer = answer;
      for (const block of blocks) {
        if (block.type !== "tool_use" || !block.id || !block.name) continue;
        if (!turn.calls.has(block.id) && !roomForEntry()) return;
        turn.calls.set(block.id, { name: block.name, answer });
        // The Runaway watch (ADR-0035): each call of Claude Code's own tools that the stream shows,
        // while the Turn is live. A trip refuses each later call, this one too, and `claude` stops at
        // the step boundary.
        if (!turn.tools.has(block.name) && live() && watch.count(block.name, block.input ?? {})) turn.run?.end();
      }
      if (!main) return;
      turn.read = true;
      // The model has read the prompt: its notices are in the Turn (ADR-0062).
      if (turn.reserved.length > 0) {
        void ackNotices(menuOptions, deps.instanceId, turn.reserved);
        turn.reserved = [];
      }
      const kept = record(
        renderMessage({
          role: "assistant",
          content: blocks.flatMap((block): Record<string, unknown>[] => {
            if (block.type === "text" && block.text) return [{ type: "text", text: block.text }];
            if (block.type === "thinking" && block.thinking) return [{ type: "thinking", thinking: block.thinking }];
            // A Menu or MCP call is printed by its server, when it reaches it.
            if (block.type === "tool_use" && block.name && !turn.tools.has(block.name)) {
              return [{ type: "toolCall", id: block.id ?? "", name: block.name, arguments: block.input ?? {} }];
            }
            return [];
          }),
        } as never),
      );
      const text = blocks.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("\n");
      // The history's text is a part of the record's, which `record` counted.
      if (kept && text) deps.appendMessage({ role: "assistant", text });
      keep?.kick();
      return;
    }
    if (message.type === "result") {
      if (typeof message.subtype !== "string") return;
      if (message.subtype === "success" && message.is_error !== true) return;
      const errors = Array.isArray(message.errors)
        ? (message.errors as unknown[]).filter((e): e is string => typeof e === "string")
        : [];
      const text =
        message.subtype === "success"
          ? typeof message.result === "string"
            ? message.result
            : ""
          : [message.subtype, ...errors].join(": ");
      // Whether the failure is the provider's is `proxy`'s count, read at the withdraw (M-8).
      turn.failure = scrub(text.slice(0, FAILURE_TEXT_BYTES));
    }
  };

  /** Run one query of the Turn, until its result or the end of its process: "result" or "ended".
   * `last`: no resume follows an end of this process, so the Turn's token is withdrawn before any
   * wait on the process. */
  const runOnce = async (
    text: string,
    options: Options,
    signal: AbortSignal,
    last: boolean,
  ): Promise<"result" | "ended" | "broken"> => {
    // The Turn may have ended since the token was given (an abort, a cut): `claude` does not start.
    if (!live()) return "result";
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    let proc: GuestClaudeProcess | undefined;
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage;
      // The input stays open while the Turn runs, so the Harness can interrupt it.
      await finished;
    })();
    const q = query({
      prompt,
      options: {
        ...options,
        spawnClaudeCodeProcess: claudeSpawner(children, (made) => (proc = made), graceMs),
      },
    });
    let stopping = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    // The fallback, for a `claude` that did not stop at the step boundary within the grace: the
    // token is withdrawn first, so nothing spends while the process ends, and `claude` is
    // interrupted. After another grace, and once the token is withdrawn (a bounded wait), its input
    // closes, and a process that does not exit then is ended.
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      const withdrawn = turn.end?.() ?? Promise.resolve();
      void q.interrupt().catch(() => undefined);
      stopTimer = setTimeout(() => {
        void (async () => {
          await within(withdrawn, graceMs);
          finish();
          if (!proc) return;
          await within(proc.exited, graceMs);
          await proc.end(graceMs);
        })();
      }, graceMs);
    };
    const end = (): void => {
      graceTimer ??= setTimeout(stop, graceMs);
    };
    turn.run = { end };
    const onAbort = () => end();
    signal.addEventListener("abort", onAbort, { once: true });
    let result = false;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      for await (const message of q as AsyncIterable<unknown>) {
        // After the result, a message is not the Turn's: no record, no failure. A message that is no
        // object is no message (L-4).
        if (result || !isRecord(message)) continue;
        // A resumed `claude` whose earlier process ended while a task ran tells the model that the
        // task stopped, and sends a success result before it answers the prompt (claude 2.1.346).
        // That result is not the end of this Turn.
        if (message.type === "result" && message.subtype === "success" && !message.is_error && !turn.read && live()) {
          continue;
        }
        heard(message);
        if (message.type === "result") {
          result = true;
          turn.closed = true;
          // The Turn is over: its token is withdrawn before the input closes, so nothing spends
          // while the process ends. A `claude` that does not exit within the grace is ended: the
          // Turn does not wait for it.
          await turn.end?.();
          finish();
          exitTimer = setTimeout(() => void proc?.end(graceMs), graceMs);
        }
      }
    } catch (err) {
      // After a terminal pick the Workspace's teardown can cut the stream first: that is no fault.
      if (!result && !stopping && live()) {
        const error = scrub(err instanceof Error ? err.message : String(err));
        // The reader broke while the process ran: the Sandbox's bytes broke the stream (C-3).
        if (proc !== undefined && !proc.ended) turn.broke = error;
        log(
          logLine("harness", [
            ["action", "claude-ended"],
            ["agent", deps.agentName],
            ["error", error],
            // The tail's end holds the cause, so the whole tail is kept, in parts. The Turn's token
            // never is (M-7).
            ...logParts("stderr", proc?.stderrTail ? scrub(proc.stderrTail).trim() : undefined),
            ["msg", "claude ended in the middle of a Turn"],
          ]),
        );
      }
    } finally {
      clearTimeout(graceTimer);
      clearTimeout(stopTimer);
      clearTimeout(exitTimer);
      signal.removeEventListener("abort", onAbort);
      turn.run = undefined;
      // While the Harness waits on the process, an abort withdraws the token at once. The listener
      // stays until the waits end.
      const onLateAbort = (): void => void turn.end?.();
      signal.addEventListener("abort", onLateAbort, { once: true });
      try {
        // The token is withdrawn before any wait on the process (H-9): a process whose exit does not
        // come keeps no token live. Only a resume of this Turn, which uses the token, keeps it.
        const resumes = !result && !stopping && !last && live() && proc?.fault === undefined;
        if (!resumes || signal.aborted) await within(turn.end?.() ?? Promise.resolve(), graceMs);
        finish();
        // The input ended, so `claude` exits; one that does not is ended. Each wait is bounded
        // (`GuestClaudeProcess.end`).
        if (proc) {
          await within(proc.exited, graceMs);
          await proc.end(graceMs);
        }
      } finally {
        signal.removeEventListener("abort", onLateAbort);
      }
    }
    if (result || stopping) return "result";
    // `claude` wrote a line above the bound: the process was ended for it.
    if (proc?.fault !== undefined) {
      turn.broke = proc.fault;
      return "broken";
    }
    turn.ends.push(exitWords(proc));
    return "ended";
  };

  return async (submission, signal, seat) => {
    // The usage is known only when `proxy` answers the withdraw, and the sweep may come first: the
    // Settlement waits for it (`holdSettlement`).
    const release = seat?.holdSettlement(settleHoldMs(graceMs, deps.guestTurns.withdrawMs));
    menuOptions.slot = submission.slot ?? "";
    if (keep) keep.slot = menuOptions.slot;
    work.running.clear();
    work.inflight = 0;
    work.polls = 0;
    work.seat = seat;
    watch.reset();
    turn.over = false;
    turn.run = undefined;
    turn.answer = "";
    turn.picks.clear();
    turn.calls.clear();
    turn.decisions.clear();
    turn.cut = false;
    turn.failure = undefined;
    turn.reserved = [];
    turn.signal = signal;
    turn.tools = new Map();
    turn.read = false;
    turn.end = undefined;
    turn.closed = false;
    turn.kept = 0;
    turn.token = "";
    turn.broke = undefined;
    turn.ends = [];

    const definition = resolveDefinition(submission.definition, submission);
    const guestHarness = definition.guestHarness;
    if (!guestHarness) throw new Error("this Turn names no guest harness: the engine in the Harness runs it");
    const model = resolveModel(deps.models, definition.model);
    const guest = guestModelsFor(model, guestHarness.extraModels, guestCatalogOf(deps.models));
    if ("refusal" in guest) throw new Error(guest.refusal);

    const read = await readTurnSurface(menuOptions, deps.instanceId, signal);
    const mcpList = await turnMcpTools(deps.mcp, submission, definition.cwd, signal);
    // The first Turn of a guest harness in a Sandbox checks the program, before a token is made.
    const version = await claudeVersionIn(children, definition.cwd, signal);

    turn.briefings = briefingsOf(read.menu);
    told.heard(read.allowed);
    const menu = read.menu.map((item) => endedBy(item, signal, seat?.cut));
    const tools: EngineTool[] = [
      ...(deps.mcp ? mcpTools(deps.mcp.conversation, mcpList).map((tool) => abortedBy(tool, signal)) : []),
      ...(menuTools(menu) as EngineTool[]),
    ];
    turn.tools = new Map(tools.map((tool) => [tool.name, tool]));
    // The servers answer each refused call with its refusal: the decision of the PreToolUse hook, or a
    // Turn that ended since (ADR-0024).
    const mcpServers = claudeMcpServers(tools, served);
    const { prompt, reserved } = turnPrompt(submission, read, definition, turn.briefings);
    turn.reserved = reserved;
    const effort = effortOf(definition.thinkingLevel);

    const registration = newGuestTurn();
    turn.token = registration.token;
    const admitted = admittedModelIds(guest);
    const standIn = await standInFor(deps.models, model);
    // `proxy` may hold the token from the moment that the POST leaves, also when its answer does not
    // come back: the Turn withdraws it then too. Only a refusal of `proxy` holds nothing.
    let held = true;
    let ending: Promise<void> | undefined;
    /** `proxy`'s count of the Turn's calls that failed upstream, from the withdraw (ADR-0087). */
    let failed: GuestTurnFailed | undefined;
    turn.end = () =>
      (ending ??= (async () => {
        try {
          if (!held) return;
          // `proxy` refuses the token from now on and ends its calls in flight: what the Turn spent
          // is the Settlement's usage.
          const withdrawn = await deps.guestTurns.withdraw(registration.id);
          failed = withdrawn.failed;
          const spent = priceGuestUsage(withdrawn.byModel, modelsOf(guest));
          if (spent) seat?.spent(spent);
        } catch (err) {
          // The Usage of the Turn did not come: its Settlement carries no usage, and says why.
          seat?.lost(`proxy gave no count of the Turn: ${err instanceof Error ? err.message : String(err)} (ADR-0086)`);
          log(
            logLine("harness", [
              ["action", "withdraw-failed"],
              ["agent", deps.agentName],
              ["error", err instanceof Error ? err.message : String(err)],
              ["msg", "proxy did not withdraw the token of a Turn (ADR-0086)"],
            ]),
          );
        } finally {
          release?.();
        }
      })());
    // A stopping Harness cuts the Turn while it waits only on its pick's answer (ADR-0031): the pick
    // answers `cutPickResult` (`endedBy`), `claude` stops at the step boundary, and the Turn
    // withdraws its token at the result, so the cut's Settlement carries what it spent.
    const onCut = (): void => {
      turn.cut = true;
      if (turn.run) turn.run.end();
      else void turn.end?.();
    };
    seat?.cut.addEventListener("abort", onCut, { once: true });
    try {
      try {
        await deps.guestTurns.register(
          {
            id: registration.id,
            token: registration.token,
            target: modelTargetOf(model.provider),
            ...(standIn !== undefined ? { standIn } : {}),
            models: admitted,
          },
          signal,
        );
      } catch (err) {
        if (err instanceof GuestTurnRefused) held = false;
        throw err;
      }
      const options = (resume: string | undefined): Options =>
        claudeOptions(
          {
            token: registration.token,
            guest,
            extraModels: guestHarness.extraModels,
            definition,
            baseEnv: children.env,
            home,
            projectDir: session.projectDir,
            mcpServers,
            hooks,
            briefing: standing(definition.instructions, definition.workspace, mcpList.length > 0, ""),
          },
          resume,
        );

      print([
        `[guest harness] claude-code ${version}, model ${guest.main.id}, effort ${effort}: ` +
          "the lines of this Turn come from a program in the Sandbox (ADR-0086)",
      ]);
      print([`[prompt] ${prompt}`]);
      deps.appendMessage({ role: "user", text: prompt });

      // Whether the session that the next process resumes holds this Turn's prompt.
      let kept = true;
      for (let restarts = 0; ; restarts++) {
        const where = await session.restore(children, home);
        if (where === "none" && session.id !== undefined) {
          // No session file in the Sandbox and no copy: the conversation starts a new session.
          log(
            logLine("harness", [
              ["action", "session-gone"],
              ["agent", deps.agentName],
              ["msg", "the guest harness's session is gone: a new one starts (ADR-0086)"],
            ]),
          );
          session.forget();
        }
        let text = prompt;
        if (restarts > 0) {
          // The machine restarted under the Turn: resume once. When the session holds the Turn's
          // prompt, the model reads the restart and the Allowed picks of now. When it does not (the
          // copy of the end of the last Turn was put back, there is no session, or `claude` ended
          // before it read the prompt), the model reads the restart and the Turn's prompt again.
          const allowed = [...(told.last ?? read.allowed)];
          text = briefedPrompt(
            CLAUDE_RESTARTED,
            kept && where === "in-place"
              ? turnPart({
                  workspace: definition.workspace,
                  cwd: definition.cwd,
                  allowed,
                  toolName: menuToolName,
                  briefings: turn.briefings,
                })
              : turnPrompt(submission, { ...read, allowed }, definition, turn.briefings).prompt,
          );
          print([`[prompt] ${text}`]);
          deps.appendMessage({ role: "user", text });
        }
        turn.read = false;
        turn.broke = undefined;
        const ended = await runOnce(text, options(session.id), signal, restarts >= 1);
        if (ended === "result" || !live()) break;
        // A line above the bound: the Sandbox's bytes, which a resume would read again (H-6).
        // `runOnce` sets it.
        const broke = turn.broke as string | undefined;
        if (ended === "broken") throw new Error(broke);
        if (restarts >= 1) {
          throw new Error(
            broke !== undefined
              ? `the stream of claude from the Sandbox broke twice in one Turn (${broke.slice(0, 300)}), so the Turn fails (ADR-0086)`
              : // Workspace code runs as the user of `claude` and can end it: the Harness does not know
                // the cause, so the text gives only what it saw (C-3).
                `claude in the Sandbox ended two times in the middle of one Turn (${turn.ends.join(", then ")}), so the Turn fails (ADR-0061)`,
          );
        }
        kept = turn.read;
      }
      if (watch.tripped) throw new RunawayError(watch.tripped);
      if (turn.over) return TURN_OVER;
      // The cut settled the Submission already (`Conversation.cutIfOnPick`).
      if (turn.cut) throw new Error("a stopping Harness cut the Turn while it waited on its pick's answer (ADR-0031)");
      if (signal.aborted) throw new Error("the run aborted");
      if (turn.failure !== undefined) {
        // Whether the failure is the provider's is `proxy`'s count of the Turn's failed calls, read
        // at the withdraw: the text of the result comes from the Sandbox, so it is never the source
        // (ADR-0087, ADR-0086).
        await turn.end?.();
        // The prefix that a provider limit has (ADR-0064) comes only from `proxy`'s count of a call
        // that failed upstream with a limit: never from the Sandbox's text (M-8).
        if (failed !== undefined && failed.limit > 0) {
          throw new ProviderError(`${PROVIDER_LIMIT}: ${turn.failure}`, true);
        }
        if (failed !== undefined && failed.other > 0) throw new ProviderError(turn.failure, false);
        throw new Error(turn.failure);
      }
    } finally {
      seat?.cut.removeEventListener("abort", onCut);
      turn.run = undefined;
      // The token is withdrawn in every case, if no end of the Turn withdrew it first.
      await turn.end();
      turn.end = undefined;
      await session.copyOut(children, home);
      keep?.kick();
    }
  };
}

/** How a `claude` process ended, as the Harness saw it: its exit code or its signal. */
function exitWords(proc: GuestClaudeProcess | undefined): string {
  if (proc === undefined) return "it did not start";
  const by = proc.killed ? ", which the Harness sent" : "";
  if (proc.signalCode !== null) return `signal ${proc.signalCode}${by}`;
  if (proc.exitCode !== null) return `exit code ${proc.exitCode}`;
  return "no exit status";
}

/** The distinct models of a Turn. */
function modelsOf(models: GuestModels): Model<Api>[] {
  return [models.main, models.haiku, models.sonnet, models.opus, models.fable];
}
