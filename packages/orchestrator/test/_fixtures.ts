// Shared test harness for the Machine-host suites (run-host + http + auth): ONE real template and
// ONE mock FlueClient, so every suite drives the same wiring.
//
// The Agent's up-channel is exercised the real way — through the registration table, via the same
// `sendToAgent` / `POST /agents/:iid/events` path a Harness's pick takes (ADR-0013). There is no MCP
// here because there is none in jr2: the Harness presents the Menu to its model itself.

import { assign, createMachine, spawnChild } from "xstate";
import { z } from "zod";
import { defineEvent } from "../src/turns/define-event.ts";
import { doneEvent, requestReviewEvent } from "./_example-events.ts";
import { jr2Setup } from "../src/authoring/setup.ts";
import { agentActorWith } from "../src/turns/actor.ts";
import { ConversationNotKept } from "../src/turns/harness-client.ts";
import { agent } from "../src/turns/agent-slot.ts";
import type {
  AgentAdmission,
  AgentAdmitOptions,
  AgentRunInput,
  AgentRunPort,
  AgentTurnInput,
  AgentTurnPlacement,
  StreamedKill,
  ListedKill,
} from "../src/turns/actor.ts";
import type { AgentDefinition } from "../src/turns/agent.ts";
import { SqliteSnapshotStore } from "../src/runs/snapshot-store.ts";
import type { SnapshotStore } from "../src/runs/snapshot-store.ts";
import type { WorkflowDef } from "../src/runs/run-host.ts";
import type { AbortCause, Notice, PodMemoryKill, Settlement, SteeringMessage } from "@jr2/agent-protocol/wire";

/** An AgentRunPort the test drives by hand: capture admissions/attaches, settle or fault them. */
export class MockFlueClient implements AgentRunPort {
  /** Every fresh admit this port served, in order (a nudge is a later admit on the same iid). */
  admits: AgentRunInput[] = [];
  /** The DEFINITION each of those admits carried (ADR-0049) — the actor reads it off its own
   * slot's closure, so this is where a test sees that it left the Orchestrator with the Turn. */
  definitions: AgentDefinition[] = [];
  /** The notices each of those admits carried (ADR-0062) — `[]` for an admit that carried none. */
  notices: Notice[][] = [];
  /** The Steering messages each of those admits carried (ADR-0002) — `[]` for none. */
  steering: SteeringMessage[][] = [];
  /** Hold admits unanswered, so a test can restart the host BEFORE an admission is ledgered. */
  holdAdmits = false;
  private heldAdmits: Array<() => void> = [];
  /** What `holds()` answers: whether the Harness still has the conversation. */
  held = true;
  /** Every conversation `holds()` was asked about. */
  heldAsked: string[] = [];
  /** What a `kept` admission finds (ADR-0062): false refuses it, as a Harness that keeps no such
   * conversation does, so a test can make `holds()` answer "held" — a timeout's answer — while the
   * Harness keeps nothing. */
  keeps = true;
  /** Whether each of `admits` was for a kept conversation. */
  kept: boolean[] = [];
  /** Every `kept` admission this port refused (see {@link keeps}); none of them is in `admits`. */
  refused: AgentRunInput[] = [];
  /** What `memoryKills()` answers (ADR-0062): the pod's guard kills, as the Harness keeps them — a
   * read removes nothing. */
  podKills: PodMemoryKill[] = [];
  /** How many times `memoryKills()` was asked. */
  podKillsAsked = 0;
  /** The guard-kill listener of the settle in flight (ADR-0061), for `guardKill()`. */
  private onMemoryLimit: ((kill: StreamedKill) => void) | undefined;
  /** The admission minted on the LATEST admit. Distinct per admit so ledgers are assertable. */
  minted: AgentAdmission | undefined;
  /** Every admission `settle()` was asked to follow (fresh AND re-attached). */
  settled: AgentAdmission[] = [];
  /** Set when the actor abandons an in-flight settle (stop/CANCEL). */
  abandoned = false;
  /** Every submission the actor ended remotely (ADR-0024), in order. */
  aborts: Array<{ agentName: string; instanceId: string; cause?: AbortCause }> = [];
  /** Hold aborts unresolved, so a test can drive the abort→next-admit ORDERING by hand. */
  holdAborts = false;
  private heldAborts: Array<() => void> = [];
  private pending: Array<{ resolve: (settlement?: Settlement) => void; reject: (err: unknown) => void }> = [];
  private seq = 0;

  /** The one fresh admit, in the single-turn suites (undefined on a pure re-attach). */
  get admitted(): AgentRunInput | undefined {
    return this.admits[0];
  }

  admit(input: AgentRunInput, opts: AgentAdmitOptions): Promise<AgentAdmission> {
    if (opts.kept && !this.keeps) {
      this.refused.push(input);
      return Promise.reject(new ConversationNotKept(`no conversation "${input.instanceId}" (mock)`));
    }
    this.admits.push(input);
    this.kept.push(opts.kept === true);
    this.definitions.push(opts.definition);
    this.notices.push(opts.notices ?? []);
    this.steering.push(opts.steering ?? []);
    const minted: AgentAdmission = {
      streamUrl: `http://mock/agents/${input.agentName}/${input.instanceId}`,
      offset: `adm-${++this.seq}`,
      submissionId: `sub-${this.seq}`,
    };
    this.minted = minted;
    if (!this.holdAdmits) return Promise.resolve(minted);
    return new Promise((resolve) => this.heldAdmits.push(() => resolve(minted)));
  }

  /** Answer the held admits (see {@link holdAdmits}). */
  releaseAdmits(): void {
    for (const resolve of this.heldAdmits.splice(0)) resolve();
  }

  holds(_agentName: string, instanceId: string): Promise<boolean> {
    this.heldAsked.push(instanceId);
    return Promise.resolve(this.held);
  }

  memoryKills(_opts?: { signal?: AbortSignal }): Promise<ListedKill[] | undefined> {
    this.podKillsAsked++;
    return Promise.resolve([...this.podKills]);
  }

  /** The Harness's memory guard killed the Agent's processes during the settle in flight. */
  guardKill(kill: StreamedKill): void {
    this.onMemoryLimit?.(kill);
  }

  /** Every read of a swept Submission's Settlement that the actor made after its stop (ADR-0087):
   * a `settle` with no guard-kill listener, which only that read is. Not in {@link settled}. */
  sweptReads: AgentAdmission[] = [];
  /** What a swept read gets when the sweep (`abort`) settles its Submission: a Settlement, an
   * error to reject with, or undefined to resolve with no Settlement (which counts nothing). */
  sweptSettlement: ((admission: AgentAdmission) => Settlement | Error | undefined) | undefined;
  /** Hold the swept reads open at the sweep, so a test can settle them by hand ({@link settleSwept}). */
  holdSwept = false;
  private swept: Array<{ admission: AgentAdmission; resolve: (s?: Settlement) => void; reject: (e: unknown) => void }> =
    [];

  /** Answer each swept read of the conversation `agentName/instanceId` (all when none is named) as
   * {@link sweptSettlement} says. */
  settleSwept(conversation?: string): void {
    for (const read of [...this.swept]) {
      if (conversation !== undefined && !read.admission.streamUrl.endsWith(`/${conversation}`)) continue;
      this.swept.splice(this.swept.indexOf(read), 1);
      const out = this.sweptSettlement?.(read.admission);
      if (out instanceof Error) read.reject(out);
      else read.resolve(out);
    }
  }

  settle(
    admission: AgentAdmission,
    opts?: { signal?: AbortSignal; onMemoryLimit?: (kill: StreamedKill) => void },
  ): Promise<Settlement | void> {
    if (opts?.onMemoryLimit === undefined) {
      this.sweptReads.push(admission);
      return new Promise<Settlement | void>((resolve, reject) => {
        const read = { admission, resolve, reject };
        this.swept.push(read);
        const drop = () => {
          const at = this.swept.indexOf(read);
          if (at >= 0) this.swept.splice(at, 1);
          reject(opts?.signal?.reason);
        };
        if (opts?.signal?.aborted) return drop();
        opts?.signal?.addEventListener("abort", drop, { once: true });
      });
    }
    this.settled.push(admission);
    this.onMemoryLimit = opts?.onMemoryLimit;
    // Stays live until completed, faulted, or abandoned (the mechanics-tier default is "admitted,
    // never settles").
    return new Promise<Settlement | void>((resolve, reject) => {
      this.pending.push({ resolve, reject });
      // A real wire client's wait rejects with the signal's reason (harness-client.ts `sleep`) —
      // at once, for a signal that was aborted before the wait began.
      if (opts?.signal?.aborted) {
        this.abandoned = true;
        return reject(opts.signal.reason);
      }
      opts?.signal?.addEventListener(
        "abort",
        () => {
          this.abandoned = true;
          reject(opts.signal!.reason);
        },
        { once: true },
      );
    });
  }

  /** The `submissionId` each sweep named, in order (`undefined` when it named none). */
  abortSubmissions: Array<string | undefined> = [];

  abort(agentName: string, instanceId: string, opts?: { cause?: AbortCause; submissionId?: string }): Promise<void> {
    this.abortSubmissions.push(opts?.submissionId);
    // The cause rides only when the actor sends one: a sweep with no cause reads as before.
    this.aborts.push({ agentName, instanceId, ...(opts?.cause ? { cause: opts.cause } : {}) });
    // The sweep settles the Submission, so its swept read ends (ADR-0087).
    if (!this.holdSwept) this.settleSwept(`${agentName}/${instanceId}`);
    if (!this.holdAborts) return Promise.resolve();
    return new Promise<void>((resolve) => this.heldAborts.push(resolve));
  }

  /** Let a held abort resolve — what the next turn on that iid is waiting on. */
  releaseAborts(): void {
    for (const resolve of this.heldAborts.splice(0)) resolve();
  }

  /** Simulate the current submission settling COMPLETED (the no-signal case, unless a domain
   * event was delivered first), with `settlement` when a test gives one. */
  complete(settlement?: Settlement): void {
    this.pending.pop()?.resolve(settlement);
  }

  /** Simulate the current submission settling failed (infra fault, post flue-side retries). */
  fault(reason: string): void {
    this.pending.pop()?.reject(new Error(reason));
  }

  /** Simulate a settlement with a TYPED `SettlementError` — the rejection carries `settlement`
   * the way the wire client's `SettlementFault` does, so the actor can switch on `error.type`
   * (ADR-0035's runaway class) without this suite touching the wire. */
  faultSettled(type: string, message: string, more: Record<string, unknown> = {}): void {
    this.pending.pop()?.reject(
      Object.assign(new Error(`submission settled failed: ${message}`), {
        settlement: { submissionId: `sub-${this.seq}`, outcome: "failed", error: { type, message, ...more } },
      }),
    );
  }
}

export type Ctx = { sandbox?: string; summary?: string };

/** The Agent these fixtures carry (ADR-0049): a slot's definition, declared by the Machine itself.
 * Its CONTENT never matters here — no model is ever called — but its identity does: the same
 * definition builds the slot the template declares and the mock-ported slot a test provides over
 * it, which is what makes the two the same Agent. */
export const coderDefinition: AgentDefinition = {
  model: "test/model",
  instructions: "you are the test coder",
};

/**
 * A minimal real template standing in for a coding workflow, on the example event set (ADR-0011:
 * the events are the WORKFLOW's vocabulary — `request_review`, not a jr2 name), authored via
 * jr2Setup (ADR-0015: vocabulary rides the machine; the mechanism events are injected into the
 * union). The Agent is the `coder` SLOT the machine carries (ADR-0049); tests swap it for one
 * over a MockFlueClient via `provide` — the same slot key, a different port.
 *
 * `sandbox` rides the run input into the `coder` invocation, so a test can register an agent
 * surface that BELONGS to a Sandbox (what a control credential is scoped against — ADR-0013) or, by
 * omitting it, one that belongs to no pod at all (a workspace-less run against the stub Harness).
 */
export const codingTemplate = jr2Setup({
  types: {} as { context: Ctx; input: { sandbox?: string } },
  events: [doneEvent, requestReviewEvent],
  actors: { coder: agent(coderDefinition) },
}).createMachine({
  on: { "agent.fault": {} },
  id: "m",
  context: ({ input }) => ({ sandbox: input.sandbox }),
  initial: "active",
  states: {
    active: {
      invoke: {
        id: "coder",
        src: "coder",
        // The mechanics tier's seat, WRITTEN DOWN (ADR-0057): this Turn states its placement
        // because there is no `workspace()` here to resolve it from, and the annotation is what
        // makes the pair legal — an `AgentTurnInput` alone carries no mechanism at all.
        input: ({ context }): AgentTurnInput & AgentTurnPlacement => ({
          endpoint: "http://harness.invalid", // the mock port never dials it
          sandbox: context.sandbox,
          prompt: "do work",
        }),
      },
      // The Menu is derived from the INVOKING state's transitions (ADR-0015), so they live here,
      // on the state that holds the Turn; its modes record how far the turn got, and `.review`
      // is an internal target, so the pick that moves the record does not restart the Turn. The
      // guard is what makes the second `request_review` a pick that moves nothing (ADR-0029): one
      // review per Turn, and the Menu the next Submission lists narrows to `done`.
      on: {
        request_review: {
          target: ".review",
          guard: ({ context }) => context.summary === undefined,
          actions: assign({ summary: ({ event }) => event.summary }),
        },
        done: "#m.done",
      },
      initial: "running",
      states: {
        running: {},
        review: {},
      },
    },
    done: { type: "final" },
  },
});

/** Build a workflow def whose `coder` slot runs over a fresh MockFlueClient, recorded per instance
 * — the unit-test seam ADR-0049 names: `provide({ actors: { coder: … } })`, the same definition. */
export function codingDef(clients: Map<string, MockFlueClient>): WorkflowDef {
  return {
    name: "coding",
    machine: codingTemplate,
    provide: ({ instanceId }) => {
      const client = new MockFlueClient();
      clients.set(instanceId, client);
      return { actors: { coder: agentActorWith(() => client, coderDefinition) } };
    },
  };
}

/**
 * TWO turns of ONE conversation: both states say `continue: true`, so both land on this Agent's
 * one conversation in this Machine instance (ADR-0057). It is the shape ADR-0024's ordering rule
 * exists for: the second turn's admission must queue behind the first turn's abort, and the pick
 * that ended the first turn must read `turnComplete` even though the next state re-registers that
 * address.
 */
export const continuedTemplate = jr2Setup({
  types: {} as { context: Ctx; input: Record<string, never> },
  events: [doneEvent, requestReviewEvent],
  actors: { coder: agent(coderDefinition) },
}).createMachine({
  on: { "agent.fault": {} },
  id: "c",
  context: {},
  initial: "first",
  states: {
    first: {
      invoke: {
        src: "coder",
        input: {
          continue: true,
          endpoint: "http://harness.invalid",
          prompt: "turn one",
        } satisfies AgentTurnInput & AgentTurnPlacement,
      },
      on: { request_review: "second" },
    },
    second: {
      invoke: {
        src: "coder",
        // The SAME conversation: the states of one Machine differ by Menu, not by conversation.
        input: {
          continue: true,
          endpoint: "http://harness.invalid",
          prompt: "turn two",
        } satisfies AgentTurnInput & AgentTurnPlacement,
      },
      on: { done: "#c.done" },
    },
    done: { type: "final" },
  },
});

/** The Instance ID the `continued` fixture's two turns share — structural, so the test derives it
 * exactly as jr2 does (ADR-0057): `<runId>/<machine actor path>/<agent>`, root machine, epoch 0. */
export const continuedIidOf = (runId: string): string => `${runId}/root/coder`;

/** The iid of a run's live `coder` Turn, discovered the way the world discovers it — off the
 * admission. jr2 mints every id (ADR-0057), so a test that wants one asks the Harness side. */
export async function admittedIid(client: MockFlueClient): Promise<string> {
  await waitFor(() => client.admits.length > 0);
  return client.admits[0]!.instanceId;
}

/** The two-turn workflow, over one MockFlueClient per run (both turns share it, as one Harness). */
export function continuedDef(clients: Map<string, MockFlueClient>): WorkflowDef {
  return {
    name: "continued",
    machine: continuedTemplate,
    provide: ({ instanceId }) => {
      const client = new MockFlueClient();
      clients.set(instanceId, client);
      return { actors: { coder: agentActorWith(() => client, coderDefinition) } };
    },
  };
}

/**
 * TWO fresh Turns in ONE Workspace: `code`, then `check` on the same Sandbox — the coder, then the
 * tester, as the notices of ADR-0061/0062 picture them. Each state mints its own conversation; what
 * the second Turn inherits from the first is the Workspace alone.
 */
export const workspaceTemplate = jr2Setup({
  types: {} as { context: Ctx; input: { sandbox?: string } },
  events: [doneEvent, requestReviewEvent],
  actors: { coder: agent(coderDefinition) },
}).createMachine({
  on: { "agent.fault": {} },
  id: "w",
  context: ({ input }) => ({ sandbox: input.sandbox }),
  initial: "code",
  states: {
    code: {
      invoke: {
        src: "coder",
        input: ({ context }): AgentTurnInput & AgentTurnPlacement => ({
          endpoint: "http://harness.invalid",
          sandbox: context.sandbox,
          prompt: "write it",
        }),
      },
      on: { request_review: "check" },
    },
    check: {
      invoke: {
        src: "coder",
        input: ({ context }): AgentTurnInput & AgentTurnPlacement => ({
          endpoint: "http://harness.invalid",
          sandbox: context.sandbox,
          prompt: "check it",
        }),
      },
      on: { done: "#w.done" },
    },
    done: { type: "final" },
  },
});

/** The two-Turn Workspace workflow, over one MockFlueClient per run (one Harness, one pod). */
export function workspaceDef(clients: Map<string, MockFlueClient>): WorkflowDef {
  return {
    name: "workspace",
    machine: workspaceTemplate,
    provide: ({ instanceId }) => {
      const client = new MockFlueClient();
      clients.set(instanceId, client);
      return { actors: { coder: agentActorWith(() => client, coderDefinition) } };
    },
  };
}

// ---- Gate fixtures (ADR-0011): a workflow that parks on an addressable gate. -----------------

export const approveDef = defineEvent({ name: "approve", input: z.object({}) });
export const requestChangesDef = defineEvent({
  name: "request_changes",
  description: "Ask for changes before approving.",
  input: z.object({ notes: z.string() }),
});

type GatedCtx = { notes?: string };

/** Parks in `review` holding gate "F-1"; an external `approve`/`request_changes` moves it. The
 * targets are non-final so the run STAYS LIVE after the gate closes (gate gone ≠ run gone).
 * `gate` is pre-registered by jr2Setup — nothing to list (ADR-0015). */
export const gatedTemplate = jr2Setup({
  types: {} as { context: GatedCtx },
  events: [approveDef, requestChangesDef],
}).createMachine({
  id: "gated",
  context: {},
  initial: "review",
  states: {
    review: {
      invoke: {
        src: "gate",
        input: { gate: "F-1", accepts: ["approve", "request_changes"], meta: { prUrl: "https://forge/pr/1" } },
      },
      on: {
        approve: "approved",
        request_changes: { target: "changes", actions: assign({ notes: ({ event }) => event.notes }) },
      },
    },
    approved: {},
    changes: {},
  },
});

/** Invokes its gate with an accepts name the workflow does NOT declare. createMachine's typo
 * check cannot see invoke-input strings, so this builds fine and fails at INVOKE time via
 * `resolveAccepts` (ADR-0011's check, unchanged by ADR-0015). */
export const gatedOverreachTemplate = jr2Setup({
  types: {} as { context: GatedCtx },
  events: [approveDef], // request_changes deliberately missing
}).createMachine({
  id: "gated",
  context: {},
  initial: "review",
  states: {
    review: {
      invoke: { src: "gate", input: { gate: "F-1", accepts: ["approve", "request_changes"] } },
      on: { approve: "approved" },
    },
    approved: {},
  },
});

/** The gated workflow def; vocabulary rides the machine (ADR-0015). */
export function gatedDef(overrides: Partial<WorkflowDef> = {}): WorkflowDef {
  return {
    name: "gated",
    machine: gatedTemplate,
    provide: () => ({}),
    ...overrides,
  };
}

export async function mkStore(): Promise<SnapshotStore> {
  const store = new SqliteSnapshotStore(":memory:");
  await store.init();
  return store;
}

export const tick = () => new Promise((r) => setTimeout(r, 10));
/** Wait until `pred` holds, polling each 5 ms, for at most `ms` (default 10 s). The bound is
 * generous so that a slow host cannot reach it: the bound only ends a test whose predicate never
 * holds, and a poll returns at once when the predicate holds. */
export async function waitFor(pred: () => boolean, ms = 10_000): Promise<void> {
  for (let i = 0; i < Math.ceil(ms / 5); i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("waitFor: predicate never became true");
}

// ---- Child-machine fixtures ---------------------------------------------------------------------
// `coding`'s actual shape, in miniature: the root is a coordinator that `spawnChild`s a wrapper per
// feature, and the wrapper invokes its body as an INLINE machine. So the run's real state is two
// levels below the root's `value`, which is what `RunStatus.children` exists to carry — and each
// level holds a secret in context, which is what the observation projection must never carry.

type FeatureInput = { feature: string; secret: string };

/** Level 2: the body. Where the work — and a secret — actually is. It parks on its own GATE, named
 * for its feature, which is how a test moves a GRANDCHILD through the real delivery seam (a gate
 * registers from wherever it is invoked, at any depth — ADR-0011). */
const featureBody = jr2Setup({
  types: {} as { context: FeatureInput; input: FeatureInput },
  events: [approveDef],
}).createMachine({
  id: "body",
  context: ({ input }) => input,
  initial: "coding",
  states: {
    coding: {
      invoke: { src: "gate", input: ({ context }) => ({ gate: context.feature, accepts: ["approve"] }) },
      on: { approve: "shipped" },
    },
    shipped: { type: "final" },
  },
});

/** Level 1: the per-feature wrapper, reached by `spawnChild`. `createMachine`, not `setup`, so `src`
 * can be the body MACHINE OBJECT — the INLINE shape, whose `src` xstate rewrites to a generated key
 * the Console joins on. An AUTHOR may still write this; jr2's own `workspace()` no longer does, since
 * ADR-0049 made its body the named slot `body`. Kept inline here deliberately: the generated key is
 * the harder half of the join, and nothing else in the suite covers it. */
const featureWorkspace = createMachine({
  types: {} as { context: FeatureInput; input: FeatureInput },
  id: "ws",
  context: ({ input }) => input,
  initial: "provisioning",
  states: {
    provisioning: { after: { 5: "running" } },
    running: { invoke: { id: "body", src: featureBody, input: ({ context }) => context } },
  },
});

/** The root: a coordinator that spawns a wrapper per feature and then just sits there — which is
 * the whole problem the child diagrams solve. Its `value` stays "discover" while the run works.
 * It declares NO events: the gate two levels down resolves against the BODY that invokes it
 * (ADR-0049), which declares `approve` itself, so the root has no reason to name it. */
export const pipelineTemplate = jr2Setup({
  types: {} as { context: Record<string, never> },
  events: [],
  actors: { feature: featureWorkspace },
}).createMachine({
  id: "pipeline",
  context: {},
  initial: "discover",
  states: {
    discover: {
      entry: [
        spawnChild("feature", { id: "F-1", input: { feature: "F-1", secret: "SECRET-1" } }),
        spawnChild("feature", { id: "F-2", input: { feature: "F-2", secret: "SECRET-2" } }),
      ],
    },
  },
});

export function pipelineDef(): WorkflowDef {
  return { name: "pipeline", machine: pipelineTemplate, provide: () => ({}) };
}

// ---- Derived-gate fixtures (ADR-0011) ------------------------------------------------
// The fan-out shape with NO authored gate ids: the id derives from the gate's own actor path
// (spawn id + invoke id + the state key the walk stamped), so concurrent children cannot collide
// by construction — the claim that lets one machine be safe standalone AND under a pool.

type DerivedInput = { feature: string };

/** Parks on a fully-derived gate: NO input at all — id and accepts both derive. */
const derivedBody = jr2Setup({
  types: {} as { context: DerivedInput; input: DerivedInput },
  events: [approveDef],
}).createMachine({
  id: "body",
  context: ({ input }) => input,
  initial: "coding",
  states: {
    coding: { invoke: { src: "gate" }, on: { approve: "shipped" } },
    shipped: { type: "final" },
  },
});

/** The per-feature wrapper: invokes the body under the id "body", the way `workspace()` does — but
 * with an inline `src`, so the generated join key stays under test (see `featureWorkspace`). */
const derivedWrapper = createMachine({
  types: {} as { context: DerivedInput; input: DerivedInput },
  id: "ws",
  context: ({ input }) => input,
  initial: "running",
  states: { running: { invoke: { id: "body", src: derivedBody, input: ({ context }) => context } } },
});

/** Root: fans out two children running the SAME body code — the case authored ids get wrong.
 * Declares no events of its own: `approve` belongs to the body that invokes the gate (ADR-0049). */
export const derivedFanoutTemplate = jr2Setup({
  types: {} as { context: Record<string, never> },
  events: [],
  actors: { feature: derivedWrapper },
}).createMachine({
  id: "fanout",
  context: {},
  initial: "working",
  states: {
    working: {
      entry: [
        spawnChild("feature", { id: "F-1", input: { feature: "F-1" } }),
        spawnChild("feature", { id: "F-2", input: { feature: "F-2" } }),
      ],
    },
  },
});

export function derivedFanoutDef(): WorkflowDef {
  return { name: "fanout", machine: derivedFanoutTemplate, provide: () => ({}) };
}

/** Two live gates under ONE authored id (parallel regions, so both register at start): the
 * authored-bug case the registration table must keep failing loudly on. */
export const collidingGatesTemplate = jr2Setup({
  types: {} as { context: Record<string, never> },
  events: [approveDef],
}).createMachine({
  id: "colliding",
  context: {},
  type: "parallel",
  states: {
    left: {
      initial: "review",
      states: {
        review: { invoke: { src: "gate", input: { gate: "review" } }, on: { approve: "done" } },
        done: {},
      },
    },
    right: {
      initial: "review",
      states: {
        review: { invoke: { src: "gate", input: { gate: "review" } }, on: { approve: "done" } },
        done: {},
      },
    },
  },
});

/** Two UNNAMED gates in one state's invoke array — the one place the state key alone would
 * collide, so the walk suffixes the invoke ordinal. */
export const twinGatesTemplate = jr2Setup({
  types: {} as { context: Record<string, never> },
  events: [approveDef],
}).createMachine({
  id: "twin",
  context: {},
  initial: "review",
  states: {
    review: { invoke: [{ src: "gate" }, { src: "gate" }], on: { approve: "done" } },
    done: {},
  },
});

// ---- Same name, two Machines (ADR-0011, ADR-0049) -----------------------------------------------
// The pair per-Machine scoping exists for: an `approve` carrying a note in one Machine and an
// `approve` carrying a score in another, live in ONE run. Under the retired run-wide set this was
// a collision the root had to resolve; now neither Machine ever sees the other's def.

const approveNote = defineEvent({ name: "approve", input: z.object({ note: z.string() }) });
const approveScore = defineEvent({ name: "approve", input: z.object({ score: z.number() }) });

/** The nested Machine: its own `approve`, its own payload, its own gate. */
const scoredInner = jr2Setup({
  types: {} as { context: { score?: number }; output: { score?: number } },
  events: [approveScore],
}).createMachine({
  id: "inner",
  context: {},
  initial: "waiting",
  states: {
    waiting: {
      invoke: { src: "gate" },
      on: { approve: { target: "done", actions: assign({ score: ({ event }) => event.score }) } },
    },
    done: { type: "final" },
  },
  // The score leaves as OUTPUT, so what the nested Machine's own `approve` delivered is still
  // assertable once the run has settled and its children are gone.
  output: ({ context }) => ({ score: context.score }),
});

/** The root: parallel, so its own gate and the nested Machine's are open at the same moment. */
export const sameNameTemplate = jr2Setup({
  types: {} as { context: { note?: string; innerScore?: number } },
  events: [approveNote],
  actors: { inner: scoredInner },
}).createMachine({
  id: "outer",
  context: {},
  type: "parallel",
  states: {
    own: {
      initial: "waiting",
      states: {
        waiting: {
          invoke: { src: "gate" },
          on: { approve: { target: "done", actions: assign({ note: ({ event }) => event.note }) } },
        },
        done: { type: "final" },
      },
    },
    nested: {
      initial: "running",
      states: {
        running: {
          invoke: {
            id: "inner",
            src: "inner",
            onDone: { target: "done", actions: assign({ innerScore: ({ event }) => event.output.score }) },
          },
        },
        done: { type: "final" },
      },
    },
  },
});

export function sameNameDef(): WorkflowDef {
  return { name: "same-name", machine: sameNameTemplate, provide: () => ({}) };
}
