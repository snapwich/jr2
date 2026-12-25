// The facts of a Turn that the Agent actor tells the run's tap (ADR-0087): its open and its end,
// with the cause and the duration; its nudges, wakes and Runaway rerolls; and the labels it gives
// the record's count of Usage. One Turn is one run of the actor's callback: a nudge, a wake and a
// reroll are Submissions of the same Turn, and a park is not an end.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assign, createActor, fromPromise, sendTo, setup, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { defineEvent, eventMap } from "../../src/turns/define-event.ts";
import {
  agentActorWith,
  markChartAgent,
  type AgentAdmission,
  type AgentRunInput,
  type MemoryKill,
} from "../../src/turns/actor.ts";
import type { AgentDefinition } from "../../src/turns/agent.ts";
import { chartSchema } from "../../src/chart/chart.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import type { LevelSample } from "../../src/telemetry/metrics.ts";
import { openBodyWith } from "../../src/chart/open-body-actor.ts";
import { pool, source, type PoolNextInput } from "../../src/authoring/pool.ts";
import { bindRun, RegistrationTable, type RunBinding } from "../../src/turns/registration.ts";
import { RunHost, type WorkflowDef } from "../../src/runs/run-host.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { createTap, type RunTapEvent, type TurnLabels } from "../../src/turns/tap.ts";
import { attachVocabulary } from "../../src/turns/vocabulary.ts";
import { SUBMISSION_RUNAWAY } from "@jr2/agent-protocol/wire";
import { workspace, type SandboxPort } from "../../src/authoring/workspace.ts";
import { mkStore, MockFlueClient, waitFor } from "../_fixtures.ts";
import { toml } from "../_toml.ts";

const pingEvent = defineEvent({ name: "ping", input: z.object({}) });

const baseInput: AgentRunInput = {
  agentName: "coder",
  instanceId: "inst-42",
  endpoint: "http://sandbox-7.harness.local:8080",
  prompt: "do the thing",
  tools: ["ping"],
};

const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * One Agent's Turn under a parent Machine whose `ping` is Allowed only while `open` (an `OPEN`
 * event opens it), with a run binding that keeps what the actor tells the tap, the labels that it
 * gives `used`, and the open Turns.
 */
function turn(
  client: MockFlueClient,
  opts: { input?: AgentRunInput; open?: boolean; chart?: boolean; extra?: Partial<RunBinding> } = {},
) {
  const events: RunTapEvent[] = [];
  const used: Array<TurnLabels | undefined> = [];
  const ledger: Record<string, AgentAdmission> = {};
  const openTurns = new Map<string, TurnLabels>();
  const logic = agentActorWith(() => client, { model: "test/model", instructions: "i" });
  const machine = setup({
    types: {} as { context: { open: boolean } },
    actors: { coder: opts.chart ? markChartAgent(logic) : logic },
  }).createMachine({
    id: "parent",
    context: { open: opts.open ?? true },
    initial: "running",
    states: {
      running: {
        invoke: { id: "run", src: "coder", input: opts.input ?? baseInput },
        on: {
          ping: { target: "done", guard: ({ context }) => context.open },
          OPEN: { actions: assign({ open: true }) },
          CANCEL_RUN: { actions: sendTo("run", { type: "CANCEL" }) },
        },
      },
      done: {},
    },
  });
  attachVocabulary(machine, eventMap("test", [pingEvent]));
  const actor = createActor(machine);
  const binding: RunBinding = {
    runId: "run-1",
    workflow: "test",
    table: new RegistrationTable(),
    recordAdmission: (iid, admission) => (ledger[iid] = admission),
    used: (_key, _admission, _settlement, labels) => void used.push(labels),
    tap: (event) => events.push(event),
    openTurns,
    ...opts.extra,
  };
  bindRun(actor.system, binding);
  actor.start();
  return { actor, binding, events, used, ledger, openTurns };
}

const ofType = (events: RunTapEvent[], type: RunTapEvent["type"]) => events.filter((e) => e.type === type);
/** The events of one type as a metric reads them: the type and the labels. The fields that a span
 * reads are in turn-trace.test.ts. */
const countedOf = (events: RunTapEvent[], type: RunTapEvent["type"]) =>
  ofType(events, type).map((e) => ({ type: e.type, labels: e.labels }));

test("a Turn is open from its start to its end, and its end counts once with its cause and its duration", async () => {
  const mock = new MockFlueClient();
  const { actor, events, openTurns } = turn(mock);
  await tick();
  assert.deepEqual([...openTurns], [["inst-42", { agent: "coder" }]]);

  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.equal(openTurns.size, 0, "the end removes the open Turn");
  const ended = ofType(events, "turn-ended");
  assert.equal(ended.length, 1);
  const end = ended[0] as Extract<RunTapEvent, { type: "turn-ended" }>;
  assert.deepEqual(end.labels, { agent: "coder", cause: "aborted" });
  assert.ok(end.startedAt <= end.at);
  actor.stop();
  await tick();
  assert.equal(ofType(events, "turn-ended").length, 1, "a second stop ends nothing");
});

test("an `agentName` that is not the slot key that started the Agent counts as `other`", async () => {
  const mock = new MockFlueClient();
  const { actor, events, openTurns } = turn(mock, { input: { ...baseInput, agentName: "SECRET-from-context" } });
  await tick();
  assert.deepEqual([...openTurns], [["inst-42", { agent: "other" }]]);
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.deepEqual(ofType(events, "turn-ended")[0]?.labels, { agent: "other", cause: "aborted" });
  assert.ok(!JSON.stringify(events).includes("SECRET"));
});

test("a Turn whose state its pick left ends with the cause `pick`", async () => {
  const mock = new MockFlueClient();
  const { actor, events } = turn(mock, { extra: { turnEndedByPick: () => true } });
  await tick();
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.deepEqual(ofType(events, "turn-ended")[0]?.labels, { agent: "coder", cause: "pick" });
});

test("a Turn that faulted ends with the cause `fault`, and its Submission counts under its labels", async () => {
  const mock = new MockFlueClient();
  const { actor, events, used } = turn(mock);
  await tick();
  mock.fault("stream reset by peer");
  await tick();
  assert.deepEqual(used, [{ agent: "coder" }], "the cut Submission counts as not known, under the Agent's label");
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.deepEqual(ofType(events, "turn-ended")[0]?.labels, { agent: "coder", cause: "fault" });
});

test("a park is not an end: the Turn leaves the open Turns and no end is told", async () => {
  const mock = new MockFlueClient();
  const { actor, binding, events, openTurns } = turn(mock);
  await tick();
  binding.hostStopping = true;
  actor.stop();
  await tick();
  assert.equal(openTurns.size, 0);
  assert.deepEqual(ofType(events, "turn-ended"), []);
});

test("a nudge and a reroll are the same Turn: each is told once, and one Turn stays open", async () => {
  const mock = new MockFlueClient();
  const { actor, events, openTurns } = turn(mock);
  await tick();
  mock.faultSettled(SUBMISSION_RUNAWAY, "repeated an identical tool call 4 times");
  await tick();
  assert.deepEqual(countedOf(events, "turn-rerolled"), [{ type: "turn-rerolled", labels: { agent: "coder" } }]);
  mock.complete();
  await tick();
  assert.deepEqual(countedOf(events, "turn-nudged"), [{ type: "turn-nudged", labels: { agent: "coder" } }]);
  assert.equal(openTurns.size, 1, "a reroll and a nudge open no second Turn");
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.equal(ofType(events, "turn-ended").length, 1);
  assert.equal(openTurns.size, 0);
});

test("a wake is told as a wake, not as a nudge", async () => {
  const mock = new MockFlueClient();
  const { actor, events } = turn(mock, { open: false });
  await tick();
  mock.complete();
  await tick();
  assert.deepEqual(ofType(events, "turn-woken"), [], "no pick is Allowed: the Turn waits");
  actor.send({ type: "OPEN" });
  await tick();
  assert.deepEqual(countedOf(events, "turn-woken"), [{ type: "turn-woken", labels: { agent: "coder" } }]);
  assert.deepEqual(ofType(events, "turn-nudged"), []);
  actor.send({ type: "CANCEL_RUN" });
  await tick();
});

test("an Agent that a Chart minted counts under `chart`, in its tap events and in its count of Usage", async () => {
  const mock = new MockFlueClient();
  const { actor, events, used, openTurns } = turn(mock, { chart: true });
  await tick();
  assert.deepEqual([...openTurns.values()], [{ agent: "chart" }]);
  mock.fault("stream reset by peer");
  await tick();
  assert.deepEqual(used, [{ agent: "chart" }]);
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.deepEqual(ofType(events, "turn-ended")[0]?.labels, { agent: "chart", cause: "fault" });
});

test("every Turn ledgers its start, and a re-attached Turn measures its duration from it", async () => {
  const mock = new MockFlueClient();
  const fresh = turn(mock);
  await tick();
  assert.ok(fresh.ledger["inst-42"]?.turnStarted, "a Turn on no Workspace ledgers its start too");
  fresh.actor.send({ type: "CANCEL_RUN" });
  await tick();

  const started = new Date(Date.now() - 3_600_000).toISOString();
  const attach: AgentAdmission = {
    streamUrl: "http://mock/agents/coder/inst-42",
    offset: "adm-9",
    submissionId: "sub-9",
    turnStarted: started,
  };
  const again = turn(new MockFlueClient(), { input: { ...baseInput, prompt: undefined, attach } });
  await tick();
  again.actor.send({ type: "CANCEL_RUN" });
  await tick();
  const end = ofType(again.events, "turn-ended")[0] as Extract<RunTapEvent, { type: "turn-ended" }>;
  assert.equal(end.startedAt, Date.parse(started));
});

test("with no tap and no open Turns on the binding, a Turn runs as before", async () => {
  const mock = new MockFlueClient();
  const { actor } = turn(mock, { extra: { tap: undefined, openTurns: undefined } });
  await tick();
  mock.complete();
  await tick();
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.equal(mock.admits.length, 2, "the nudge went out");
});

test("a tap that throws changes nothing that the Turn does", async () => {
  const mock = new MockFlueClient();
  const { actor } = turn(mock, {
    extra: {
      tap: () => {
        throw new Error("a broken count");
      },
    },
  });
  await tick();
  mock.complete();
  await tick();
  assert.equal(mock.admits.length, 2, "the nudge went out");
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  assert.equal(mock.aborts.length, 1, "the end still aborts the Submission");
});

// --- The `agent` label of real Machines of `jr2Setup` (D20) ---------------------------------------

const ENDPOINT = "http://harness.invalid";
const coderDefinition: AgentDefinition = { model: "stub/model", instructions: "you are the test coder" };

const labelHosts: RunHost[] = [];
after(async () => {
  for (const host of labelHosts) for (const run of host.list()) await host.stop(run.runId);
});

/** A RunHost with a tap, whose live runs the file stops at its end. */
async function labelHost(extra: Partial<ConstructorParameters<typeof RunHost>[0]> = {}): Promise<RunHost> {
  const host = new RunHost({ store: await mkStore(), tap: createTap(), ...extra });
  labelHosts.push(host);
  return host;
}

/** The open Turns at a scrape, by their labels as text. */
function turnsOpen(levels: LevelSample[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of levels) {
    if (s.metric !== "jr2_turns_open") continue;
    const key = JSON.stringify(s.labels ?? {});
    out[key] = (out[key] ?? 0) + s.value;
  }
  return out;
}

test("the agent label of a real Machine: an Agent invoked by its slot key counts under its name (D20)", async () => {
  const client = new MockFlueClient();
  const machine = jr2Setup({ events: [pingEvent], actors: { coder: agent(coderDefinition) } }).createMachine({
    on: { "agent.fault": {} },
    id: "solo",
    initial: "work",
    states: {
      work: { invoke: { src: "coder", input: { prompt: "go", endpoint: ENDPOINT } }, on: { ping: "done" } },
      done: {},
    },
  });
  const host = await labelHost();
  host.register({
    name: "solo",
    machine,
    provide: () => ({ actors: { coder: agentActorWith(() => client, coderDefinition) } }),
  });
  await host.start("solo");
  await waitFor(() => client.admits.length === 1);
  assert.deepEqual(turnsOpen(host.levels()), { '{"workflow":"solo","agent":"coder"}': 1 });
});

/** The review-loop Chart: the lent `coder`, then the `reviewer` that the Chart mints. */
const reviewLoop = readFileSync(new URL("../fixtures/charts/review-loop.chart.toml", import.meta.url), "utf8");

test("the agent label in a Chart: a lent Agent keeps its name, an Agent that the Chart mints counts as `chart` (D20)", async () => {
  const coder = new MockFlueClient();
  const minted = new MockFlueClient();
  const machine = jr2Setup({
    types: {} as { context: { chart: unknown; endpoint: string; task: string } },
    events: [],
    actors: {
      coder: agentActorWith(() => coder, coderDefinition),
      body: openBodyWith(
        {
          lends: { agents: ["coder"], guards: ["underLimit"] },
          allows: { models: ["stub/model"], workspace: ["none", "write"] },
          ceilings: { turns: 20, wallClock: "2h", transitions: 5000, fanOut: 4, size: 65536 },
        },
        { mintAgent: (_slot, def) => agentActorWith(() => minted, def) },
      ),
    },
    guards: { underLimit: () => true } as never,
  }).createMachine({
    on: { "agent.fault": {} },
    id: "charted",
    input: z.object({ endpoint: z.string(), task: z.string(), chart: chartSchema }),
    context: ({ input }: { input: { chart: unknown; endpoint: string; task: string } }) => ({ ...input }),
    initial: "run",
    states: {
      run: {
        invoke: {
          src: "body",
          input: ({ context }: { context: { chart: unknown; endpoint: string; task: string } }) => ({ ...context }),
          onDone: "done",
        },
      },
      done: { type: "final" },
    },
  } as never) as unknown as AnyStateMachine;
  const host = await labelHost();
  host.register({ name: "charted", machine, provide: () => ({}) });
  await host.start("charted", { endpoint: ENDPOINT, task: "add a flag", chart: toml(reviewLoop) });
  await waitFor(() => coder.admits.length === 1);
  assert.deepEqual(turnsOpen(host.levels()), { '{"workflow":"charted","agent":"coder"}': 1 });
  host.sendToAgent(coder.admits[0]!.instanceId, { type: "submit" });
  await waitFor(() => minted.admits.length === 1);
  assert.deepEqual(turnsOpen(host.levels()), { '{"workflow":"charted","agent":"chart"}': 1 });
});

test("the agent label in a Pool: an Agent of the worker's Machine counts under its name (D20)", async () => {
  const client = new MockFlueClient();
  type Item = { id: string };
  const worker = jr2Setup({
    types: {} as { context: { item: Item }; input: { item: Item } },
    events: [pingEvent],
    actors: { coder: agentActorWith(() => client, coderDefinition) },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "workerBody",
    context: ({ input }) => ({ item: input.item }),
    initial: "work",
    states: {
      work: { invoke: { src: "coder", input: { prompt: "go", endpoint: ENDPOINT } }, on: { ping: "done" } },
      done: { type: "final" },
    },
  });
  const items: Item[] = [{ id: "ITEM-SECRET" }];
  const machine = pool(worker, {
    id: "pooled",
    source: source<Item>({
      next: fromPromise(async ({ input }: { input: PoolNextInput }) => {
        const item = items.find((i) => !input.active.includes(i.id)) ?? null;
        if (item) items.splice(items.indexOf(item), 1);
        return { item, open: 0 };
      }),
      wake: defineEvent({ name: "work_ready", audience: "external", input: z.object({}) }),
      pollEvery: 5,
    }),
    itemId: (i) => i.id,
    cap: 1,
    itemInput: (i) => ({ item: i }),
    onDrained: "final",
  });
  const host = await labelHost();
  host.register({ name: "pooled", machine, provide: () => ({}) });
  await host.start("pooled");
  await waitFor(() => client.admits.length === 1);
  assert.deepEqual(turnsOpen(host.levels()), { '{"workflow":"pooled","agent":"coder"}': 1 });
});

/** A Sandbox backend that places at once and answers one endpoint. */
class LabelSandbox implements SandboxPort {
  leaseIntervalMs = 60_000;
  async place() {}
  async provision() {
    return { endpoint: "http://sandbox.test" };
  }
  async attach(req: { repos: Array<{ slot: string }> }) {
    return { repos: Object.fromEntries(req.repos.map((r) => [r.slot, `/work/${r.slot}`])) };
  }
  async renew() {}
  async releaseHold() {}
  continuity(_name: string, listener: (seen: { present: true }) => void) {
    queueMicrotask(() => listener({ present: true }));
    return () => {};
  }
  harnessRestarts() {
    return () => {};
  }
  async memoryFault(): Promise<MemoryKill | undefined> {
    return undefined;
  }
  async destroy() {}
}

test("the agent label in a Workspace: an Agent of the body that workspace() runs counts under its name (D20)", async () => {
  const client = new MockFlueClient();
  const body = jr2Setup({
    events: [pingEvent],
    actors: { coder: agentActorWith(() => client, coderDefinition) },
  }).createMachine({
    on: { "workspace.lost": {}, "agent.fault": {} },
    id: "body",
    initial: "work",
    states: {
      work: { invoke: { src: "coder", input: { prompt: "go", cwd: "/work/app/fix" } }, on: { ping: "done" } },
      done: { type: "final" },
    },
  });
  const def: WorkflowDef = {
    name: "wrapped",
    machine: workspace(body as never, { repos: { app: "https://example.test/app.git" } }) as unknown as AnyStateMachine,
    provide: () => ({}),
  };
  const host = await labelHost({ sandbox: new LabelSandbox() });
  host.register(def);
  await host.start("wrapped");
  await waitFor(() => client.admits.length === 1);
  assert.deepEqual(turnsOpen(host.levels()), { '{"workflow":"wrapped","agent":"coder"}': 1 });
});
