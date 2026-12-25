// `agent(definition)` (ADR-0049): the Agent slot of a Machine, bound to the real client of the Harness
// wire. A Machine carries its Agents, and the client is made for each Turn from `input.endpoint`.
//
// It is apart from actor.ts so that the actor's logic and its unit tests are wire-free, and apart from
// harness-client.ts so that the client knows no slot.

import type { AgentDeclaration } from "./agent.ts";
import { agentActorWith, type AgentLogic } from "./actor.ts";
import { createHarnessAgentRunClient } from "./harness-client.ts";
import { harnessWireOf } from "./harness-transport.ts";

/**
 * Make an Agent: an actor slot that runs one Turn of a model each time a state invokes it. Put it
 * under `actors` in `jr2Setup`, and invoke it by its key: `actors: { coder: agent(…) }`, then
 * `invoke: { src: "coder", input: { prompt } }`. The key is the Agent's name.
 *
 * The invoke's `input` is the Turn: `prompt` (required), `cwd`, `model`, `thinkingLevel` and
 * `continue`. `cwd` is the absolute directory where the Working tools work. Under Repo Slots it
 * is required: a Worktree that a cut made, `<slot>/default` to read, or `/work`. An Agent with
 * `workspace: "none"`, and a Workspace with no Repo Slot, need no `cwd`. `continue: true` continues the Agent's conversation
 * in this Machine. Absent, each Turn starts a new conversation. `continue` is the literal `true`,
 * not a `boolean`. A Turn can join only a conversation that an earlier Turn started with
 * `continue: true`. Thus in a retry loop, put `continue: true` on each Turn, also on the first, so
 * that attempt 2 sees attempt 1. Then a Runaway on the first Turn gets no second start, because a
 * continued Turn gets none (ADR-0035). Spread it only when a state must start a clean conversation
 * on some Turns only: `...(context.clean ? {} : { continue: true as const })`. A clean Turn does not
 * start the continued conversation again: the next Turn with `continue: true` joins the earlier
 * one. The Turn ends when the state that invoked the Agent exits, usually on a pick from the
 * Agent's Menu.
 *
 * The actor of an Agent never finishes, so an `onDone` on its invoke never runs. Give the Agent a
 * pick, such as `finish`, and route on it. When a Turn fails with no pick, jr2 sends the event
 * `agent.fault` to the Machine. It is an event, not an error of the invoke, so an `onError` does
 * not get it. Route it on each state that invokes an Agent, or once on a state above them:
 * `on: { "agent.fault": "failed" }`. `jr2 check` and `jr2 up` refuse a state that invokes an
 * Agent with no route for it, and an `agent.fault` that no transition takes ends the run `error`.
 *
 * An Agent with `workspace: "write"` or `"read"` works in a Sandbox, so invoke it inside a
 * `workspace()` body. An Agent with `workspace: "none"` can run anywhere. A model can lack the
 * definition's thinking level: see {@link ThinkingLevel}.
 *
 * When a Turn starts, it refuses:
 * - a key in `input` that a Turn does not have: ``agent "<slot>": the Turn's input carries
 *   `<key>`, which a Turn has no use for — its input is its Frame (`prompt`, `cwd`), its Dials
 *   (`model`, `thinkingLevel`), and `continue` (ADR-0057)``
 * - no `cwd` under Repo Slots: ``turn <id>: agent "<slot>" works under a Workspace with Repo Slots
 *   (<slots>) and its Turn framed no `cwd`: say where it works, a Worktree, or `cwd: "/work"` above
 *   them (ADR-0057)``
 * - a `cwd` that is not an absolute path: ``agent "<slot>": the Turn's Frame carries a `cwd` that
 *   is not an absolute path — the Frame says WHERE this Turn works (ADR-0057), and a Turn rooted
 *   anywhere else would work in the wrong directory silently``. The Harness makes this refusal
 *   when it admits the Turn, and the error starts with `harness admission failed (400): `.
 * - an Agent with Working tools outside a `workspace()`: ``turn <id>: agent "<slot>" has
 *   workspace: "<access>" — invoke it inside a workspace() (ambient resolution)``
 * - a Turn that states its Turn Placement on a deployed Instance: ``turn <id>: agent "<slot>"
 *   states its Turn Placement (endpoint "<url>"): this Instance dials each Harness on the mutual
 *   TLS of the placement that it resolves (ADR-0058), so a Turn takes its Harness from its
 *   definition or its enclosing workspace()``
 * - a `model` that is still `open`: ``agent "<slot>" has an Open model — nobody bound it; bind it
 *   where the Machine is registered (`customize(<machine>, { agents: { <slot>: { model:
 *   "<provider>/<model>" } } })`), because a packaged Machine cannot pick a model on your behalf
 *   (ADR-0054)``. `jr2 up` refuses this before it builds anything.
 *
 * @param declaration - The Agent's definition (see {@link AgentDefinition}). `model` may be `open`
 *   in a Machine that you publish as a package.
 * @returns The actor logic of the Agent's slot.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import {
 *   agent,
 *   defineEvent,
 *   fail,
 *   isReady,
 *   jr2Setup,
 *   workspace,
 *   worktree,
 *   type Workspaced,
 * } from "@jr2/orchestrator";
 *
 * const finish = defineEvent({
 *   name: "finish",
 *   description: "Call this when `node --test` passes.",
 *   input: z.object({}),
 * });
 * const runInput = z.object({ branch: z.string() });
 * type BodyInput = Workspaced<z.infer<typeof runInput>, "app">;
 *
 * const fixTree = (context: BodyInput) => `${context.workspace.repos.app}/fix` as const;
 *
 * const body = jr2Setup({
 *   types: {} as { input: BodyInput; context: BodyInput },
 *   events: [finish],
 *   actors: {
 *     coder: agent({
 *       model: "anthropic/claude-haiku-5-5",
 *       instructions: "You fix failing tests. You change no test.",
 *     }),
 *     cut: worktree(),
 *     fail: fail(),
 *   },
 * }).createMachine({
 *   id: "fix",
 *   context: ({ input }) => input,
 *   on: { "workspace.lost": ".lost", "agent.fault": ".failed" },
 *   initial: "cutting",
 *   states: {
 *     cutting: {
 *       invoke: {
 *         src: "cut",
 *         input: ({ context }) => ({ path: fixTree(context), branch: context.branch }),
 *         onDone: [{ guard: ({ event }) => isReady(event.output), target: "coding" }, { target: "notCut" }],
 *       },
 *     },
 *     coding: {
 *       invoke: {
 *         src: "coder",
 *         input: ({ context }) => ({
 *           prompt: "Make `node --test` pass, then commit.",
 *           cwd: fixTree(context),
 *           thinkingLevel: "high",
 *         }),
 *       },
 *       on: { finish: "done" },
 *     },
 *     done: { type: "final" },
 *     notCut: { invoke: { src: "fail", input: { reason: "the Worktree was not cut" } } },
 *     failed: { invoke: { src: "fail", input: { reason: "the Agent's Turn could not go on" } } },
 *     lost: { invoke: { src: "fail", input: { reason: "the Sandbox is gone" } } },
 *   },
 * });
 *
 * export const machine = workspace(body, {
 *   input: runInput,
 *   repos: { app: "https://github.com/you/app.git" },
 * });
 * ```
 *
 * @see docs/concepts/agents-and-turns.md
 * @see docs/guides/write-a-workflow.md
 * @see docs/reference/decisions/0049-a-machine-carries-its-parts-and-composes-by-invoke.md
 * @see docs/reference/decisions/0057-a-turn-is-its-frame-its-dials-and-whether-it-continues.md
 */
export function agent<const D extends AgentDeclaration>(
  declaration: D,
): AgentLogic & (D extends { workspace: "none" } ? { readonly definition: { readonly workspace: "none" } } : unknown);

export function agent(declaration: AgentDeclaration): AgentLogic {
  // THE authoring surface for an Agent (ADR-0049): one definition in, one actor slot out. The
  // slot key is the Agent's name (the Harness route, the minted iid, the markers), so a name the
  // Machine does not carry is a compile error on `src`, and two Machines in one run may each carry
  // their own `coder`.
  //
  // Everything live is constructed per-invocation from serializable input: the wire client from
  // `input.endpoint` (which Sandbox's Harness — or the wire-compatible dev stub; either way it's
  // only a URL, one code path). Lives here, not in actor.ts, so the actor logic and its unit
  // tests never touch the wire.
  //
  // It takes a DECLARATION (ADR-0054), so a packaged Machine may write `agent({ model: open, … })`
  // and leave the one part it cannot honestly fill to whoever registers it. What rides the Turn
  // is still an `AgentDefinition`: the actor narrows on start and refuses an Open one there.
  return agentActorWith(
    (endpoint, pinned) => createHarnessAgentRunClient({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
    declaration,
  );
}
