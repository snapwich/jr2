// @jr2/orchestrator — the Authoring surface (GLOSSARY.md): the names an author writes in a
// workflow module or in `jr2.config.ts`, and no other name. A name is here when an author writes
// it; a name an author only meets through inference (a jr2Setup event union, a gate's input, a
// pick's Frame) stays internal. A workflow authors against ONE package — `defineEvent`,
// `jr2Setup`, `workspace`, … all import from "@jr2/orchestrator" (ADR-0015) — and an Assistant that
// reads this file reads the whole of what it may write.
//
// Named re-exports only, never `export *`: each name below is a decision, and
// test/authoring/authoring-surface.test.ts pins the list. The kit's own packages (the CLI, the e2e suite,
// the Harness's tests) import "@jr2/orchestrator/internal", which has the names here that
// they use, and the runtime besides.

// Machine and events: the setup a workflow writes its Machine with, the events its parties send,
// and the guard that makes a writing decline other senders (ADR-0011, ADR-0015).
export { defineEvent } from "./turns/define-event.ts";
export { jr2Setup } from "./authoring/setup.ts";
export { sentBy } from "./turns/party.ts";
export type { HostInjectedInput } from "./turns/vocabulary.ts";

// Gates: a Gate slot hears a Hook (ADR-0011).
export { gate, relook } from "./authoring/gate.ts";
export type { Delivered, GateLook, GateOutcome, GateReply } from "./authoring/gate.ts";

// Failure: the Part a Machine invokes to fail its run, and the guard that tells a Failure from a
// defect in an `onError` (ADR-0073).
export { fail, isFailure } from "./turns/fail.ts";

// Agents: an Agent slot and the definition it carries (ADR-0028, ADR-0049).
export { agent } from "./turns/agent-slot.ts";
export type { AgentDefinition, AgentMcpServer, ExtraModels, GuestHarness, ThinkingLevel } from "./turns/agent.ts";

// Workspaces and Repos: a Sandbox and the Repo Slots it binds (ADR-0012, ADR-0051).
export { workspace } from "./authoring/workspace.ts";
export type { Workspaced } from "./authoring/workspace.ts";
export type { Binding, RepoSlot } from "./authoring/parts.ts";

// Effects: work a Machine does outside itself, as an actor slot (ADR-0067, ADR-0068, ADR-0071,
// ADR-0079),
// and what an author writes between a pick and that work.
export { arg, fileAt } from "./effects/effect.ts";
export type { CommandOutput, ParsedCommandOutput, LaterOutcome } from "./effects/effect.ts";
export { command } from "./effects/command-effect.ts";
export { basic, bearer, file } from "./effects/http-parts.ts";
export { http } from "./effects/http-effect.ts";
export { secret, text } from "./effects/http-parts.ts";
export type { HttpOutput } from "./effects/effector-wire.ts";
export { push } from "./effects/sandbox-effect.ts";
export type { PushOutput } from "./effects/sandbox-effect.ts";
export { branchName, isReady, readyOf, worktree } from "./effects/worktree.ts";
export { handoff } from "./effects/handoff.ts";
export type { Handoff } from "./effects/handoff.ts";
export type { AnyFramePath } from "./turns/actor.ts";
export type {
  AnyWorktreePath,
  FramePath,
  WorktreeFound,
  WorktreeInput,
  WorktreeOptions,
  WorktreeOutput,
  WorktreePath,
  WorktreeReady,
  WorktreeRefused,
} from "./effects/worktree.ts";
export { dispatch } from "./effects/dispatch-effect.ts";
export type { DispatchOutput } from "./effects/effect.ts";
export { mcp } from "./effects/mcp-effect.ts";
export type { McpCallOptions, McpOptions, McpReadOptions } from "./effects/mcp-effect.ts";
export type { McpCallOutput, McpOutput, McpReadOutput } from "./effects/effector-wire.ts";
export { faultOf, passed, returnedOf } from "./effects/outcome.ts";
export { answer, fromPick, paramsOf } from "./turns/pick.ts";
export { ProgramError, script } from "./effects/script-effect.ts";
export type { Program, ProgramOptions, ScriptOutput, Shell } from "./effects/script-effect.ts";
export { CallError, query, retry } from "./effects/query-effect.ts";
export type { Calls, QueryOutput, RetryOptions } from "./effects/query-effect.ts";

// Steering: the Machine's free text to one of its Agents, which the Agent hears once (ADR-0002).
export { steer } from "./authoring/steer.ts";

// Composition: a part left Open, a Machine's parts retuned, a Pool over a Source (ADR-0017,
// ADR-0049, ADR-0054, ADR-0060).
export { open } from "./authoring/parts.ts";
export { customize } from "./authoring/customize.ts";
export type { Customize } from "./authoring/customize.ts";
export type { EffectBinding } from "./effects/open-effect.ts";
export type { Size, UserContainer } from "./config/size.ts";
export type { DockerDaemon } from "./config/docker.ts";
export { carry, pool, reread, skip, source } from "./authoring/pool.ts";
export type { PoolNextInput, SourceReply, SourceVerdict } from "./authoring/pool.ts";
export { schedule } from "./authoring/schedule.ts";
export type { ScheduleSpec, Tick } from "./authoring/schedule.ts";

// Charts: the Open body a Chart wrapper places in `actors`, and the Chart field that a door field
// or a planner's pick declares: a string, the Chart's TOML text, whose description is the Chart
// briefing, whole or narrowed to one wrapper (ADR-0070).
export { openBody } from "./chart/open-body-actor.ts";
export type { OpenBodyDeclaration, OpenBodyOutput } from "./authoring/open-body.ts";
export { chartSchema, chartSchemaFor } from "./chart/chart.ts";

// Config: `jr2.config.ts`, the deployment facts a Machine cannot carry (ADR-0050).
export { defineConfig } from "./config/config.ts";
export type {
  FunctionsConfig,
  JR2Config,
  McpRemoteServer,
  McpServer,
  McpStdioServer,
  MetricsConfig,
  ReadyScriptPods,
  RunsConfig,
  TitlesConfig,
  TracesConfig,
} from "./config/config.ts";
export type { EgressEntry, EgressHost } from "./config/egress.ts";
