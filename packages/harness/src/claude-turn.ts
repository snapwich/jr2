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
//   - The Runaway watch counts the tool calls that the stream shows (ADR-0035).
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

import { logLine, logParts } from "./log-line.ts";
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
import { between, ToldPicks } from "./between-steps.ts";
import { briefedPrompt, standingBriefing, turnPart, type StandingBriefing } from "./briefing.ts";
import type { ChildPolicy } from "./children.ts";
import { checkedArguments, claudeMcpServers } from "./claude-menu.ts";
import { checkClaudeVersion, claudeSpawner, END_GRACE_MS, type GuestClaudeProcess } from "./claude-process.ts";
import { CLAUDE_ENGINE_DIR, claudeConfigDir, ClaudeSession, projectDirName } from "./claude-session.ts";
import { ProviderError, RunawayError, TURN_OVER, type RunSubmission, type SubmissionSeat } from "./conversation.ts";
import type { EngineTool } from "./engine.ts";
import { admittedModelIds, guestCatalogOf, guestModelsFor, type GuestModels } from "./guest-models.ts";
import {
  GuestTurnRefused,
  newGuestTurn,
  priceGuestUsage,
  type GuestTurnFailed,
  type GuestTurns,
} from "./guest-turns.ts";
import type { ConversationKeeper } from "./keep.ts";
import { mcpTools } from "./mcp-tools.ts";
import { MENU_TOOL_PREFIX, menuToolName, menuTools } from "./menu-tools.ts";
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
} from "./menu.ts";
import { printLines, renderMessage, type PrinterOut } from "./printer.ts";
import { modelTargetOf, standInOf } from "./proxy-reach.ts";
import { PROVIDER_LIMIT, resolveModel } from "./provider.ts";
import type { EngineSeat } from "./record.ts";
import { resolveDefinition, type ResolvedDefinition, type ThinkingLevel } from "./spec.ts";
import { readTurnSurface, RunawayWatch, turnMcpTools, turnPrompt, type TurnMcp } from "./turn-rules.ts";
import type { HistoryMessage } from "./wire.ts";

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
    // this empty value, it runs no helper.
    settings: { env: modelEnv, skipWebFetchPreflight: true, apiKeyHelper: "" },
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

/** How many turns of the event loop a hook waits for the stream to show its call (`shown`). */
const SHOWN_ROUNDS = 200;

/** A content block of a model answer, as the stream gives it. */
type Block = { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown };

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
  };
  /** Per Submission: the calls that run, and how many of them only poll a pick's answer (`turn.ts`'s
   * `work`): a stopping Harness cuts a Turn that waits only on a pick (ADR-0031). */
  const work = {
    running: new Set<string>(),
    polls: 0,
    seat: undefined as SubmissionSeat | undefined,
    report(): void {
      this.seat?.waiting(this.running.size > 0 && this.running.size === this.polls);
    },
  };
  const live = (): boolean => !turn.over && !watch.tripped && !turn.cut && !turn.signal?.aborted && !turn.closed;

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
    if (toolUseId !== undefined && turn.decisions.has(toolUseId)) return turn.decisions.get(toolUseId);
    const refusal = rule(name, args, toolUseId);
    if (toolUseId !== undefined) {
      turn.decisions.set(toolUseId, refusal);
      if (refusal === undefined) {
        work.running.add(toolUseId);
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
      const answer = (toolUseId && turn.calls.get(toolUseId)?.answer) || turn.answer;
      const first = turn.picks.get(answer);
      if (first !== undefined) return stalePickResult(first);
      turn.picks.set(answer, name);
    }
    return undefined;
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

  /** One message of the stream: the record, the Runaway watch, the model answers. */
  const heard = (message: SDKMessage): void => {
    if (message.type === "system" && message.subtype === "init") {
      session.set(message.session_id);
      return;
    }
    if (message.type === "assistant") {
      const main = message.parent_tool_use_id === null;
      const answer = message.message.id;
      if (main) turn.answer = answer;
      const blocks = message.message.content as Block[];
      for (const block of blocks) {
        if (block.type !== "tool_use" || !block.id || !block.name) continue;
        turn.calls.set(block.id, { name: block.name, answer });
        // The Runaway watch (ADR-0035): every tool call that the stream shows, while the Turn is live.
        // A trip refuses each later call, this one too, and `claude` stops at the step boundary.
        if (live() && watch.count(block.name, block.input ?? {})) turn.run?.end();
      }
      if (!main) return;
      turn.read = true;
      // The model has read the prompt: its notices are in the Turn (ADR-0062).
      if (turn.reserved.length > 0) {
        void ackNotices(menuOptions, deps.instanceId, turn.reserved);
        turn.reserved = [];
      }
      print(
        renderMessage({
          role: "assistant",
          content: blocks.flatMap((block): Record<string, unknown>[] => {
            if (block.type === "text" && block.text) return [{ type: "text", text: block.text }];
            if (block.type === "thinking" && block.thinking) return [{ type: "thinking", thinking: block.thinking }];
            if (block.type === "tool_use" && block.name) {
              return [{ type: "toolCall", id: block.id ?? "", name: block.name, arguments: block.input ?? {} }];
            }
            return [];
          }),
        } as never),
      );
      const text = blocks.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("\n");
      if (text) deps.appendMessage({ role: "assistant", text });
      keep?.kick();
      return;
    }
    if (message.type === "user" && message.parent_tool_use_id === null) {
      const content = message.message.content;
      if (typeof content === "string") return;
      for (const block of content as { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) {
        if (block.type !== "tool_result" || !block.tool_use_id) continue;
        const name = turn.calls.get(block.tool_use_id)?.name;
        if (!name?.startsWith(MENU_TOOL_PREFIX)) continue;
        print(
          renderMessage({
            role: "toolResult",
            toolCallId: block.tool_use_id,
            toolName: name,
            content: [{ type: "text", text: resultText(block.content) }],
            isError: block.is_error === true,
            timestamp: Date.now(),
          }),
        );
      }
      return;
    }
    if (message.type === "result") {
      if (message.subtype === "success" && !message.is_error) return;
      const text =
        message.subtype === "success"
          ? message.result
          : [message.subtype, ...((message as { errors?: string[] }).errors ?? [])].join(": ");
      turn.failure = /\b(429|529)\b|rate.limit|overloaded/i.test(text) ? `${PROVIDER_LIMIT}: ${text}` : text;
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
  ): Promise<"result" | "ended"> => {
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
      for await (const message of q) {
        // After the result, a message is not the Turn's: no record, no failure.
        if (result) continue;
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
        log(
          logLine("harness", [
            ["action", "claude-ended"],
            ["agent", deps.agentName],
            ["error", err instanceof Error ? err.message : String(err)],
            // The tail's end holds the cause, so the whole tail is kept, in parts.
            ...logParts("stderr", proc?.stderrTail ? proc.stderrTail.trim() : undefined),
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
        const resumes = !result && !stopping && !last && live();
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
    return result || stopping ? "result" : "ended";
  };

  return async (submission, signal, seat) => {
    // The usage is known only when `proxy` answers the withdraw, and the sweep may come first: the
    // Settlement waits for it (`holdSettlement`).
    const release = seat?.holdSettlement(settleHoldMs(graceMs, deps.guestTurns.withdrawMs));
    menuOptions.slot = submission.slot ?? "";
    if (keep) keep.slot = menuOptions.slot;
    work.running.clear();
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
    const mcpServers = claudeMcpServers(tools, (name, toolUseId, args) => ended() ?? decide(name, args, toolUseId));
    const { prompt, reserved } = turnPrompt(submission, read, definition, turn.briefings);
    turn.reserved = reserved;
    const effort = effortOf(definition.thinkingLevel);

    const registration = newGuestTurn();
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
          // The Usage of the Turn did not come: its Settlement carries no usage.
          seat?.lost();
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
        const ended = await runOnce(text, options(session.id), signal, restarts >= 1);
        if (ended === "result" || !live()) break;
        if (restarts >= 1) {
          throw new Error(
            "claude ended twice in the middle of one Turn, so the Turn fails as a fault of the machine (ADR-0016, ADR-0061)",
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
        if (failed !== undefined && failed.limit + failed.other > 0) {
          throw new ProviderError(turn.failure, failed.limit > 0);
        }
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

/** The distinct models of a Turn. */
function modelsOf(models: GuestModels): Model<Api>[] {
  return [models.main, models.haiku, models.sonnet, models.opus, models.fable];
}

/** The text of a tool result's content, as the stream gives it. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part: { type?: string; text?: string }) => (part.type === "text" && part.text ? [part.text] : []))
    .join("\n");
}
