// The facts of a Turn that a Turn's span reads (ADR-0087), as the Agent actor tells them to the
// run's tap: its start, with its keys, its live conversation and the names that it can call; its
// nudges, wakes and rerolls, with their times; the Notices that it takes, by kind alone; the end
// of each read of a Submission's Usage; and its end, with the Submission whose read is still open.

import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, createActor, sendTo, setup } from "xstate";
import { z } from "zod";
import { defineEvent, eventMap } from "../../src/turns/define-event.ts";
import {
  agentActorWith,
  workingToolNames,
  type AgentAdmission,
  type AgentRunInput,
  type AgentRunOptions,
} from "../../src/turns/actor.ts";
import type { AgentDefinition } from "../../src/turns/agent.ts";
import type { NoticeScope, TakenNotices } from "../../src/turns/notices.ts";
import { agentAddress, bindRun, RegistrationTable, type RunBinding } from "../../src/turns/registration.ts";
import type { RunTapEvent } from "../../src/turns/tap.ts";
import { callOf } from "../../src/telemetry/trace.ts";
import { attachVocabulary } from "../../src/turns/vocabulary.ts";
import { SUBMISSION_RUNAWAY, type ModelUsage, type Settlement, type SteeringMessage } from "@jr2/agent-protocol/wire";
import { MockFlueClient, waitFor } from "../_fixtures.ts";

const pingEvent = defineEvent({ name: "ping", input: z.object({}) });
const doneEvent = defineEvent({ name: "finish", input: z.object({}) });

const TURN_ID = "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";

const baseInput: AgentRunInput = {
  agentName: "coder",
  instanceId: "inst-42",
  turnId: TURN_ID,
  endpoint: "http://sandbox-7.harness.local:8080",
  sandbox: "ws-7",
  prompt: "do the thing",
  tools: ["ping", "finish"],
};

const definition: AgentDefinition = {
  model: "test/model",
  instructions: "i",
  workspace: "read",
  mcp: [{ server: "docs", tools: "*" }, { server: "tracker" }],
};

const tick = () => new Promise((r) => setTimeout(r, 0));

const usage: ModelUsage = { input: 100, output: 10, cacheRead: 40, cacheWrite: 5, cost: 0.00045 };

/**
 * One Agent's Turn under a parent Machine whose picks are Allowed only while `open`, with a run
 * binding that keeps a ledger, the Usage methods and every tap event, in order.
 */
function turn(
  client: MockFlueClient,
  opts: {
    input?: AgentRunInput;
    open?: boolean;
    def?: AgentDefinition;
    extra?: Partial<RunBinding>;
    options?: AgentRunOptions;
  } = {},
) {
  const events: RunTapEvent[] = [];
  const ledger = new Map<string, AgentAdmission>();
  const logic = agentActorWith(() => client, opts.def ?? definition, opts.options);
  const machine = setup({
    types: {} as { context: { open: boolean } },
    actors: { coder: logic },
  }).createMachine({
    id: "parent",
    context: { open: opts.open ?? true },
    initial: "running",
    states: {
      running: {
        invoke: { id: "run", src: "coder", input: opts.input ?? baseInput },
        on: {
          ping: { target: "done", guard: ({ context }) => context.open },
          finish: { target: "done", guard: ({ context }) => context.open },
          OPEN: { actions: assign({ open: true }) },
          CANCEL_RUN: { actions: sendTo("run", { type: "CANCEL" }) },
        },
      },
      done: {},
    },
  });
  attachVocabulary(machine, eventMap("test", [pingEvent, doneEvent]));
  const actor = createActor(machine);
  const binding: RunBinding = {
    runId: "run-1",
    workflow: "test",
    table: new RegistrationTable(),
    recordAdmission: (iid, admission) => void ledger.set(iid, admission),
    admissionOf: (iid) => ledger.get(iid),
    used: () => {},
    openUsageRead: () => "opened",
    closeUsageRead: () => {},
    tap: (event) => events.push(event),
    ...opts.extra,
  };
  bindRun(actor.system, binding);
  actor.start();
  return { actor, binding, events, ledger };
}

function ofType<T extends RunTapEvent["type"]>(events: RunTapEvent[], type: T): Extract<RunTapEvent, { type: T }>[] {
  return events.filter((e): e is Extract<RunTapEvent, { type: T }> => e.type === type);
}

test("a Turn tells its start once: its keys, its live conversation, its model and the names that it can call (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const before = Date.now();
  const { actor, events, ledger } = turn(mock);
  await tick();
  const started = ofType(events, "turn-started");
  assert.equal(started.length, 1);
  assert.deepEqual(
    { ...started[0], startedAt: 0 },
    {
      type: "turn-started",
      startedAt: 0,
      restored: false,
      conversation: "inst-42",
      model: "test/model",
      names: { working: ["read", "bash", "grep", "find"], menu: ["ping", "finish"], mcp: ["docs", "tracker"] },
      workspace: "ws-7",
      turnId: TURN_ID,
      key: "inst-42",
      labels: { agent: "coder" },
    },
  );
  assert.ok(before <= started[0]!.startedAt && started[0]!.startedAt <= Date.now());
  assert.equal(
    started[0]!.startedAt,
    Date.parse(ledger.get("inst-42")!.turnStarted!),
    "the start that the ledger saves",
  );
  assert.equal(events[0]?.type, "turn-started", "the start comes before every other fact of the Turn");

  actor.send({ type: "CANCEL_RUN" });
  await tick();
  const ended = ofType(events, "turn-ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.turnId, TURN_ID);
  assert.equal(ended[0]!.key, "inst-42");
  assert.equal(ended[0]!.startedAt, started[0]!.startedAt);
  assert.equal(ofType(events, "turn-started").length, 1, "an end starts nothing");
});

test("a Turn's model Dial is its model; an invocation with no Turn ID is keyed by its Instance ID alone (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const { turnId: _t, ...noTurnId } = baseInput;
  const { events } = turn(mock, { input: { ...noTurnId, model: "test/other" } });
  await tick();
  const [started] = ofType(events, "turn-started");
  assert.equal(started!.model, "test/other");
  assert.equal("turnId" in started!, false);
  assert.equal(started!.key, "inst-42");
});

test("a restored Turn tells its start again with `restored`, its saved start and its live conversation (ADR-0087)", async () => {
  const saved = new Date(Date.now() - 3_600_000).toISOString();
  const attach: AgentAdmission = {
    streamUrl: "http://mock/agents/coder/inst-42-r1",
    offset: "adm-9",
    submissionId: "sub-9",
    instanceId: "inst-42-r1",
    turnStarted: saved,
  };
  const { actor, events } = turn(new MockFlueClient(), { input: { ...baseInput, prompt: undefined, attach } });
  await tick();
  const started = ofType(events, "turn-started");
  assert.equal(started.length, 1);
  assert.equal(started[0]!.restored, true);
  assert.equal(started[0]!.startedAt, Date.parse(saved));
  assert.equal(started[0]!.conversation, "inst-42-r1", "the live conversation, not the invocation's");
  assert.equal(started[0]!.key, "inst-42");
  actor.send({ type: "CANCEL_RUN" });
  await tick();
});

test("the Working tools as each engine prints them: jr2's engine by the `workspace` word; a guest harness by the fixed list of Claude Code's tools (ADR-0087)", () => {
  assert.deepEqual(workingToolNames({}), ["read", "write", "edit", "bash", "grep", "find"]);
  assert.deepEqual(workingToolNames({ workspace: "write" }), ["read", "write", "edit", "bash", "grep", "find"]);
  assert.deepEqual(workingToolNames({ workspace: "read" }), ["read", "bash", "grep", "find"]);
  assert.deepEqual(workingToolNames({ workspace: "none" }), []);
  const claude = [
    "Bash",
    "Read",
    "Edit",
    "Write",
    "NotebookEdit",
    "Glob",
    "Grep",
    "Agent",
    "Task",
    "TodoWrite",
    "WebFetch",
    "Skill",
    "ToolSearch",
  ];
  assert.deepEqual(workingToolNames({ workspace: "write", guestHarness: "claude-code" }), claude);
  assert.deepEqual(workingToolNames({ workspace: "read", guestHarness: { name: "claude-code" } }), claude);
  const names = { working: workingToolNames({ guestHarness: "claude-code" }), menu: ["finish"], mcp: [] };
  assert.deepEqual(callOf("Bash", names, "coder"), { span: "tool", name: "Bash" });
  assert.deepEqual(callOf("Grep", names, "coder"), { span: "tool", name: "Grep" });
  assert.deepEqual(callOf("WebSearch", names, "coder"), { span: "tool", name: "other" }, "a name outside the list");
  assert.deepEqual(callOf("bash", names, "coder"), { span: "tool", name: "other" }, "the names are the guest's own");
});

test("a reroll tells the new conversation after it is live; a nudge and a wake tell their times; each has the Turn's keys (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const { actor, events } = turn(mock);
  await tick();
  mock.faultSettled(SUBMISSION_RUNAWAY, "repeated an identical tool call 4 times");
  await tick();
  const [reroll] = ofType(events, "turn-rerolled");
  assert.equal(reroll!.conversation, "inst-42-r1");
  assert.equal(mock.admits.at(-1)!.instanceId, "inst-42-r1", "the same conversation that the reroll admitted");
  assert.equal(reroll!.turnId, TURN_ID);
  assert.equal(reroll!.key, "inst-42");
  assert.equal(typeof reroll!.at, "number");
  mock.complete();
  await tick();
  const [nudge] = ofType(events, "turn-nudged");
  assert.deepEqual(
    { ...nudge, at: 0 },
    { type: "turn-nudged", at: 0, turnId: TURN_ID, key: "inst-42", labels: { agent: "coder" } },
  );
  assert.ok(nudge!.at! >= reroll!.at!);
  actor.send({ type: "CANCEL_RUN" });
  await tick();

  const waking = new MockFlueClient();
  const w = turn(waking, { open: false });
  await tick();
  waking.complete();
  await tick();
  w.actor.send({ type: "OPEN" });
  await tick();
  const [wake] = ofType(w.events, "turn-woken");
  assert.deepEqual(
    { ...wake, at: 0 },
    { type: "turn-woken", at: 0, turnId: TURN_ID, key: "inst-42", labels: { agent: "coder" } },
  );
  w.actor.send({ type: "CANCEL_RUN" });
  await tick();
});

test("each read of a Submission's Usage ends with one `turn-usage`: counted, not known, or none (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  const { actor, events } = turn(mock);
  await tick();
  // The first Submission settles with its Usage: counted.
  mock.complete({ submissionId: "sub-1", outcome: "completed", usage: { ...usage, byModel: { "test/model": usage } } });
  await tick();
  // The nudge's Submission resolves with no Settlement: nothing to count.
  mock.complete();
  await tick();
  // The second nudge's Submission is cut with no Settlement: its Usage is not known.
  mock.fault("stream reset by peer");
  await tick();
  assert.deepEqual(
    ofType(events, "turn-usage").map((e) => ({ ...e, at: 0 })),
    [
      {
        type: "turn-usage",
        at: 0,
        submissionId: "sub-1",
        usage,
        turnId: TURN_ID,
        key: "inst-42",
        labels: { agent: "coder" },
      },
      {
        type: "turn-usage",
        at: 0,
        submissionId: "sub-2",
        usage: "none",
        turnId: TURN_ID,
        key: "inst-42",
        labels: { agent: "coder" },
      },
      {
        type: "turn-usage",
        at: 0,
        submissionId: "sub-3",
        usage: "unknown",
        turnId: TURN_ID,
        key: "inst-42",
        labels: { agent: "coder" },
      },
    ],
    "the four token counts and the cost, never the split by model",
  );
  actor.send({ type: "CANCEL_RUN" });
  await tick();
  const [ended] = ofType(events, "turn-ended");
  assert.equal(ended!.pending, undefined, "each Submission was counted: no read is open");
});

test("a Turn that a sweep ends names the Submission whose read is open; the read's end tells its Usage after the end (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  mock.holdSwept = true;
  mock.sweptSettlement = (a) =>
    Object.assign(new Error("submission settled aborted"), {
      settlement: { submissionId: a.submissionId, outcome: "aborted", usage } satisfies Settlement,
    });
  const { actor, events } = turn(mock);
  await waitFor(() => mock.settled.length === 1);
  actor.stop();
  await tick();
  const [ended] = ofType(events, "turn-ended");
  assert.equal(ended!.pending, "sub-1");
  assert.deepEqual(ofType(events, "turn-usage"), [], "the read is open");
  mock.settleSwept();
  await waitFor(() => ofType(events, "turn-usage").length === 1);
  const [counted] = ofType(events, "turn-usage");
  assert.deepEqual(
    { ...counted, at: 0 },
    {
      type: "turn-usage",
      at: 0,
      submissionId: "sub-1",
      usage,
      turnId: TURN_ID,
      key: "inst-42",
      labels: { agent: "coder" },
    },
  );
  assert.ok(events.indexOf(ended!) < events.indexOf(counted!));
});

test("a read after a sweep that ends with nothing, or that another read holds, tells `none`; a read not made names no pending Submission (ADR-0087)", async () => {
  const nothing = new MockFlueClient();
  const a = turn(nothing);
  await waitFor(() => nothing.settled.length === 1);
  a.actor.stop();
  await waitFor(() => ofType(a.events, "turn-usage").length === 1);
  assert.equal(ofType(a.events, "turn-ended")[0]!.pending, "sub-1");
  assert.equal(ofType(a.events, "turn-usage")[0]!.usage, "none");

  const refused = new MockFlueClient();
  const b = turn(refused, { extra: { openUsageRead: () => "held" } });
  await waitFor(() => refused.settled.length === 1);
  b.actor.stop();
  await tick();
  assert.equal(ofType(b.events, "turn-ended")[0]!.pending, undefined);
  const usageEvents = ofType(b.events, "turn-usage");
  assert.deepEqual(
    usageEvents.map((e) => [e.submissionId, e.usage]),
    [["sub-1", "none"]],
  );
  assert.ok(b.events.indexOf(usageEvents[0]!) < b.events.indexOf(ofType(b.events, "turn-ended")[0]!));
});

test("a read that the record counts as not known (the open list at its bound, or a count that the open on a saved record dropped) tells `unknown`, as the record counts it (ADR-0087)", async () => {
  const bound = new MockFlueClient();
  const a = turn(bound, { extra: { openUsageRead: () => "unknown" } });
  await waitFor(() => bound.settled.length === 1);
  a.actor.stop();
  await tick();
  assert.deepEqual(
    ofType(a.events, "turn-usage").map((e) => [e.submissionId, e.usage]),
    [["sub-1", "unknown"]],
  );
  assert.equal(ofType(a.events, "turn-ended")[0]!.pending, undefined, "no read is made");

  // A run that ended first: the read opens on its saved record, whose amend found the list at its
  // bound, so the record drops the read's count (`used` is false).
  const dropped = new MockFlueClient();
  dropped.sweptSettlement = (adm) =>
    Object.assign(new Error("submission settled aborted"), {
      settlement: { submissionId: adm.submissionId, outcome: "aborted", usage } satisfies Settlement,
    });
  const b = turn(dropped, { extra: { used: () => false } });
  await waitFor(() => dropped.settled.length === 1);
  b.actor.stop();
  await waitFor(() => ofType(b.events, "turn-usage").length === 1);
  assert.equal(ofType(b.events, "turn-usage")[0]!.usage, "unknown");

  // The same read that ends with no Settlement: the record counted it as not known at its open.
  const nothing = new MockFlueClient();
  const c = turn(nothing, { extra: { closeUsageRead: () => false } });
  await waitFor(() => nothing.settled.length === 1);
  c.actor.stop();
  await waitFor(() => ofType(c.events, "turn-usage").length === 1);
  assert.equal(ofType(c.events, "turn-usage")[0]!.usage, "unknown");
});

test("a Turn tells the kind of each Notice that it takes, at its admission and at a step boundary, and never a Steering message (ADR-0087)", async () => {
  const steering: SteeringMessage = {
    kind: "steering",
    scope: "slot",
    text: "STEER-SECRET: drop the table",
    author: { kind: "caller", via: "jwt", name: "CALLER-SECRET" },
    at: new Date().toISOString(),
  };
  let boundary = false;
  const takeNotices = (scope: NoticeScope): TakenNotices => {
    if (scope.turn) {
      return {
        ids: ["n-1", "n-2"],
        notices: [{ kind: "conversation-new", scope: "conversation", reason: "REASON-SECRET" }, steering],
      };
    }
    if (boundary) {
      boundary = false;
      return {
        ids: ["n-3", "n-4"],
        notices: [{ kind: "pick-answer", scope: "conversation", pick: "ping", cut: false }, steering],
      };
    }
    return { ids: [], notices: [] };
  };
  const mock = new MockFlueClient();
  const { actor, events, binding } = turn(mock, { extra: { takeNotices, acknowledgeNotices: (ids) => ids.length } });
  await tick();
  assert.equal(mock.steering[0]?.[0]?.text, steering.text, "the Steering message rode the admission");
  assert.deepEqual(
    ofType(events, "turn-notice").map((e) => [e.notice, e.turnId, e.key]),
    [["conversation-new", TURN_ID, "inst-42"]],
  );

  boundary = true;
  const reg = binding.table.lookup(agentAddress("inst-42"))!;
  const read = await reg.boundaryNotices!();
  assert.equal(read.length, 2);
  assert.equal(ofType(events, "turn-notice").length, 1, "a read reserves: nothing is taken until the Harness hears it");
  reg.noticesHeard!(read.map((r) => r.id));
  assert.deepEqual(
    ofType(events, "turn-notice").map((e) => e.notice),
    ["conversation-new", "pick-answer"],
  );
  assert.ok(!/SECRET/.test(JSON.stringify(events)), "no text of a Notice or a Steering message, and no Caller's name");
  actor.send({ type: "CANCEL_RUN" });
  await tick();
});

test("a tap that throws changes nothing that a Turn does: its read after a sweep counts as before (ADR-0087)", async () => {
  const mock = new MockFlueClient();
  mock.sweptSettlement = (a) =>
    Object.assign(new Error("submission settled aborted"), {
      settlement: { submissionId: a.submissionId, outcome: "aborted", usage } satisfies Settlement,
    });
  const counted: string[] = [];
  const { actor } = turn(mock, {
    extra: {
      used: (_key, admission) => void counted.push(admission.submissionId),
      tap: () => {
        throw new Error("a broken count");
      },
    },
  });
  await waitFor(() => mock.settled.length === 1);
  actor.stop();
  await waitFor(() => counted.length === 1);
  assert.deepEqual(counted, ["sub-1"]);
  assert.equal(mock.aborts.length, 1, "the end still aborts the Submission");
});
