// The two views of the Harness wire, held in agreement by the COMPILER (ADR-0027).
//
// `@jr2/harness` serves the wire; `src/turns/wire.ts` is the Orchestrator's own view of it, restated
// because `@jr2/orchestrator` is published to npm and `@jr2/harness` is not (ADR-0009/0043). That
// restatement is only safe if drift is caught, and `pnpm typecheck` is what catches it: every
// assignment below fails the build the moment either side's shape moves without the other.
//
// This file is the ONE place the two meet. It lives under `test/`, which is outside the package's
// `files:` list, so `@jr2/harness` stays a devDependency the published package never reaches for —
// which is the whole point of the restatement.
//
// The checks are MUTUAL (each side assignable to the other), because one direction alone passes a
// server that added a required field or a client that dropped an optional one.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as harness from "@jr2/harness/wire";
import * as client from "../../src/turns/wire.ts";
import { HANDOFF_CARRY_MS } from "../../src/effects/handoff-carry.ts";

/** Both directions, in one expression per pair: the compiler is the assertion. */
// The `[A] extends [B]` form is load-bearing: a NAKED type parameter distributes over a union, so
// `StreamEvent extends StreamEvent` would check member-by-member and collapse a half-match to
// `boolean` — which `[true, true]` still satisfies. Wrapped, the union is compared whole.
type Mutual<A, B> = [[A] extends [B] ? true : false, [B] extends [A] ? true : false];
const agree: Mutual<true, true> = [true, true];

const settlement: Mutual<client.Settlement, harness.Settlement> = agree;
const outcome: Mutual<client.SettlementOutcome, harness.SettlementOutcome> = agree;
const error: Mutual<client.SettlementError, harness.SettlementError> = agree;
const usage: Mutual<client.SubmissionUsage, harness.SubmissionUsage> = agree;
const modelUsage: Mutual<client.ModelUsage, harness.ModelUsage> = agree;
const report: Mutual<client.WorkspaceReport, harness.WorkspaceReport> = agree;
const killedProcess: Mutual<client.KilledProcess, harness.KilledProcess> = agree;
const abortCause: Mutual<client.AbortCause, harness.AbortCause> = agree;
const abortRequest: Mutual<client.AbortRequest, harness.AbortRequest> = agree;
const position: Mutual<client.StreamPosition, harness.StreamPosition> = agree;
const appended: Mutual<client.MessageAppendedEvent, harness.MessageAppendedEvent> = agree;
const settled: Mutual<client.SubmissionSettledEvent, harness.SubmissionSettledEvent> = agree;
// One way only for the guard kill's event: the client also reads an older Harness's, with no `id`
// (ADR-0062) and no `at` (ADR-0087), so its view is wider by those fields; everything this Harness
// sends, it reads.
type Reads<Server, Client> = [Server] extends [Client] ? true : false;
const stream: Reads<harness.StreamEvent, client.StreamEvent> = true;
const memoryLimit: Reads<harness.MemoryLimitEvent, client.MemoryLimitEvent> = true;
const memoryLimitTail: Mutual<
  Omit<client.MemoryLimitEvent, "id" | "at">,
  Omit<harness.MemoryLimitEvent, "id" | "at">
> = agree;
const notice: Mutual<client.Notice, harness.Notice> = agree;
const steering: Mutual<client.SteeringMessage, harness.SteeringMessage> = agree;
const steeringAuthor: Mutual<client.SteeringAuthor, harness.SteeringAuthor> = agree;
const notKept: Mutual<client.NotKeptResponse, harness.NotKeptResponse> = agree;
const memoryLimitNotice: Mutual<client.MemoryLimitNotice, harness.MemoryLimitNotice> = agree;
const sandboxRestartNotice: Mutual<client.SandboxRestartNotice, harness.SandboxRestartNotice> = agree;
const conversationNew: Mutual<client.ConversationNewNotice, harness.ConversationNewNotice> = agree;
const pickAnswerNotice: Mutual<client.PickAnswerNotice, harness.PickAnswerNotice> = agree;
const pickAnswer: Mutual<client.PickAnswer, harness.PickAnswer> = agree;
const echoStatus: Mutual<client.EchoStatusEvent, harness.EchoStatusEvent> = agree;
const echoChild: Mutual<client.EchoStatusChild, harness.EchoStatusChild> = agree;
const echoEmit: Mutual<client.EchoEmitEvent, harness.EchoEmitEvent> = agree;
const echoAdmission: Mutual<client.EchoAdmissionEvent, harness.EchoAdmissionEvent> = agree;
const echoPick: Mutual<client.EchoPickEvent, harness.EchoPickEvent> = agree;
const echo: Mutual<client.EchoEvent, harness.EchoEvent> = agree;
const echoRequest: Mutual<client.EchoRequest, harness.EchoRequest> = agree;
const attachSlot: Mutual<client.AttachSlot, harness.AttachSlot> = agree;
const attachRequest: Mutual<client.AttachRequest, harness.AttachRequest> = agree;
const attachResponse: Mutual<client.AttachResponse, harness.AttachResponse> = agree;
const attachError: Mutual<client.AttachError, harness.AttachError> = agree;
const execRequest: Mutual<client.ExecRequest, harness.ExecRequest> = agree;
const execOutcome: Mutual<client.ExecOutcome, harness.ExecOutcome> = agree;
const execRead: Mutual<client.ExecRead, harness.ExecRead> = agree;
const liveConversation: Mutual<client.LiveConversation, harness.LiveConversation> = agree;
const liveSetRequest: Mutual<client.LiveSetRequest, harness.LiveSetRequest> = agree;
const liveSetResponse: Mutual<client.LiveSetResponse, harness.LiveSetResponse> = agree;
const podKill: Mutual<client.PodMemoryKill, harness.PodMemoryKill> = agree;
const memoryKills: Mutual<client.MemoryKillsResponse, harness.MemoryKillsResponse> = agree;
const handoffRequest: Mutual<client.HandoffRequest, harness.HandoffRequest> = agree;
const handoffFrame: Mutual<client.HandoffFrame, harness.HandoffFrame> = agree;
const handoffLandFrame: Mutual<client.HandoffLandFrame, harness.HandoffLandFrame> = agree;
const handoffLanded: Mutual<client.HandoffLanded, harness.HandoffLanded> = agree;
const handoffStarted: Mutual<client.HandoffStarted, harness.HandoffStarted> = agree;
// The Settlement types the Agent actor switches on are literals, so they are held the same way: a
// renamed type on either side would otherwise read as an unknown failure, not a restart.
const runawayType: Mutual<typeof client.SUBMISSION_RUNAWAY, typeof harness.SUBMISSION_RUNAWAY> = agree;
const restartedType: Mutual<typeof client.SUBMISSION_HARNESS_RESTARTED, typeof harness.SUBMISSION_HARNESS_RESTARTED> =
  agree;

test("the client's wire shapes and the Harness's are one contract", () => {
  // The type-level claims above are already asserted by `tsc`; this reads them so the file has no
  // unused bindings, and states out loud that a green typecheck is the real assertion.
  assert.ok(stream && memoryLimit);
  for (const pair of [
    settlement,
    outcome,
    error,
    usage,
    modelUsage,
    report,
    killedProcess,
    abortCause,
    abortRequest,
    position,
    appended,
    settled,
    memoryLimitTail,
    notice,
    steering,
    steeringAuthor,
    memoryLimitNotice,
    sandboxRestartNotice,
    conversationNew,
    pickAnswerNotice,
    pickAnswer,
    echoStatus,
    echoChild,
    echoEmit,
    echoAdmission,
    echoPick,
    echo,
    echoRequest,
    attachSlot,
    attachRequest,
    attachResponse,
    attachError,
    execRequest,
    execOutcome,
    execRead,
    liveConversation,
    liveSetRequest,
    liveSetResponse,
    podKill,
    memoryKills,
    handoffRequest,
    handoffFrame,
    handoffLandFrame,
    handoffLanded,
    notKept,
    runawayType,
    restartedType,
  ]) {
    assert.deepEqual(pair, [true, true]);
  }
});

test("the wire's settlement-error literals are the ones the Harness stamps", () => {
  // Values, not types — the one part a `Mutual` check cannot see. The Agent actor switches on
  // `runaway` (ADR-0035) and never parses prose, so a one-character drift here is a fault class
  // that silently stops being recognized.
  assert.equal(client.SUBMISSION_ABORTED, harness.SUBMISSION_ABORTED);
  assert.equal(client.SUBMISSION_RUNAWAY, harness.SUBMISSION_RUNAWAY);
  assert.equal(client.STREAM_NEXT_OFFSET_HEADER, harness.STREAM_NEXT_OFFSET_HEADER);
  assert.equal(client.VIEW_UPDATES, harness.VIEW_UPDATES);
  assert.equal(client.VIEW_HISTORY, harness.VIEW_HISTORY);
  assert.equal(client.LIVE_LONG_POLL, harness.LIVE_LONG_POLL);
});

test("the bounds of the memory-kill list are the same on the two sides (ADR-0062)", () => {
  // The Harness keeps no kill that the Orchestrator drops, and answers no list larger than the
  // Orchestrator reads: the two hold one set of numbers.
  assert.equal(client.KEPT_KILLS, harness.KEPT_KILLS);
  assert.equal(client.MAX_TOLD, harness.MAX_TOLD);
  assert.equal(client.MAX_KILL_STAMP, harness.MAX_KILL_STAMP);
  assert.equal(client.MAX_KILL_NAME, harness.MAX_KILL_NAME);
  assert.equal(client.MAX_KILLS_BODY, harness.MAX_KILLS_BODY);
  assert.equal(client.MAX_KILLED_PROCESSES, harness.MAX_KILLED_PROCESSES);
  assert.deepEqual(client.KILL_CAUSES, harness.KILL_CAUSES);
  // The top processes of a guard kill (ADR-0087).
  assert.equal(client.MAX_TOP_PROCESSES, harness.MAX_TOP_PROCESSES);
  assert.equal(client.MAX_PROCESS_NAME, harness.MAX_PROCESS_NAME);
});

test("the Handoff's content type and bounds are the same on the two sides (ADR-0080)", () => {
  // The Orchestrator checks the source's answer by its content type, and holds the stream to the
  // bound that the source Harness holds; it waits longer than the step's deadline.
  assert.equal(client.HANDOFF_CONTENT_TYPE, harness.HANDOFF_CONTENT_TYPE);
  assert.equal(client.HANDOFF_MAX_BYTES, harness.HANDOFF_MAX_BYTES);
  assert.equal(client.HANDOFF_MAX_OBJECTS, harness.HANDOFF_MAX_OBJECTS);
  assert.equal(client.HANDOFF_DEADLINE_MS, harness.HANDOFF_DEADLINE_MS);
  // The child's Harness bounds a PUT by a time above the carry's (ADR-0080).
  assert.equal(HANDOFF_CARRY_MS, harness.HANDOFF_CARRY_MS);
});
