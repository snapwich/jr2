// The Conversation's re-owned semantics (ADR-0027): accept-and-queue in admission order, one
// running Submission per conversation, the abort sweep (admission order, `submission_aborted`),
// settlement outcomes, opaque monotone offsets, and long-poll parking that settlements wake.
// Turn execution is scripted — no pi, no HTTP.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  Conversation,
  NO_SWEEP_MESSAGE,
  ProviderError,
  SUBMISSION_CUT_MESSAGE,
  TURN_OVER,
  TurnOverError,
  type SubmissionSeat,
} from "../../src/turn/conversation.ts";
import { END_GRACE_MS } from "../../src/claude-code/claude-process.ts";
import { settleHoldMs } from "../../src/claude-code/claude-turn.ts";
import { PROXY_DRAIN_MS, WITHDRAW_MS } from "../../src/claude-code/guest-turns.ts";
import { conversationDir, readRecord, startRecord } from "../../src/engine/record.ts";
import type { TurnDials } from "@jr2/agent-protocol/wire";
import {
  SUBMISSION_ABORTED,
  type AdmissionRequest,
  type Settlement,
  type StreamEvent,
  type WorkspaceReport,
} from "@jr2/agent-protocol/wire";

type ScriptedRun = {
  message: string;
  /** The whole admitted request — the dials this Submission was framed with (ADR-0018)
   * reach the turn beside the prompt. */
  submission: AdmissionRequest;
  signal: AbortSignal;
  resolve: (end?: typeof TURN_OVER) => void;
  reject: (err: unknown) => void;
};

/** The definition every admission carries (ADR-0049) — irrelevant to ordering, which is what this
 * suite is about, so one constant serves them all. */
const CODER = { model: "faux/model", instructions: "code" };

/** A Conversation whose turns the test settles by hand. `admit` keeps the prompt-only shape most
 * of these tests care about; dials ride the optional second argument. */
function scripted(sweepWaitMs?: number) {
  const runs: ScriptedRun[] = [];
  const conversation = new Conversation(
    "coder",
    "iid-1",
    (submission, signal) => {
      return new Promise<void | typeof TURN_OVER>((resolve, reject) => {
        runs.push({ message: submission.message, submission, signal, resolve, reject });
      });
    },
    undefined,
    sweepWaitMs === undefined ? {} : { sweepWaitMs },
  );
  const admit = (message: string, dials?: TurnDials) => conversation.admit({ message, definition: CODER, ...dials });
  return { conversation, runs, admit };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The `usage` of a Settlement whose model never answered: known, and zero. */
const ZEROS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

function settlementEvents(conversation: Conversation, offset: string): Settlement[] {
  return conversation
    .updatesView(offset)
    .events.flatMap((event) =>
      event.type === "submission-settled"
        ? [{ submissionId: event.submissionId, outcome: event.outcome, ...(event.error ? { error: event.error } : {}) }]
        : [],
    );
}

test("admit accepts and queues: answers synchronously, only the first Submission runs", () => {
  const { conversation, runs, admit } = scripted();
  const first = admit("one");
  const second = admit("two");
  assert.equal(first.streamUrl, "/agents/coder/iid-1");
  assert.notEqual(first.submissionId, second.submissionId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.message, "one");
});

test("promotion is admission order: each settlement promotes the next Submission", async () => {
  const { conversation, runs, admit } = scripted();
  const admissions = [admit("one"), admit("two"), admit("three")];
  for (let i = 0; i < 3; i++) {
    assert.equal(runs.length, i + 1);
    runs[i]!.resolve();
    await flush();
  }
  assert.deepEqual(
    conversation.historyView().settlements,
    admissions.map(({ submissionId }) => ({ submissionId, outcome: "completed", usage: ZEROS })),
  );
});

test("a rejected turn settles failed, carrying the error message", async () => {
  const { conversation, runs, admit } = scripted();
  const { submissionId } = admit("one");
  runs[0]!.reject(new Error("provider melted"));
  await flush();
  assert.deepEqual(conversation.historyView().settlements, [
    { submissionId, outcome: "failed", error: { type: "submission_failed", message: "provider melted" }, usage: ZEROS },
  ]);
});

test("abort sweeps active + queued: aborted in admission order, signal fired, nothing promoted", async () => {
  const { conversation, runs, admit } = scripted();
  const admissions = [admit("one"), admit("two"), admit("three")];
  const { offset } = admissions[0]!;

  assert.deepEqual(conversation.abort(), { aborted: true });
  assert.equal(runs[0]!.signal.aborted, true);

  const expected = admissions.map(({ submissionId }) => ({
    submissionId,
    outcome: "aborted",
    error: { type: SUBMISSION_ABORTED },
  }));
  // A swept Submission that never ran is known: zeros.
  assert.deepEqual(
    conversation.historyView().settlements,
    expected.map((settlement) => ({ ...settlement, usage: ZEROS })),
  );
  // The sweep is also on the stream, same order — what a re-attached wait matches by.
  assert.deepEqual(settlementEvents(conversation, offset), expected);

  await flush();
  assert.equal(runs.length, 1, "swept Submissions never run");
});

test("a run that ends because its Turn is over settles nothing: the sweep settles it — ended for `pick`, aborted for no cause — and only then does the next Submission run (ADR-0024)", async () => {
  for (const [cause, expected] of [
    ["pick", { outcome: "ended", usage: ZEROS }],
    [undefined, { outcome: "aborted", error: { type: SUBMISSION_ABORTED }, usage: ZEROS }],
  ] as const) {
    const { conversation, runs, admit } = scripted();
    const { submissionId } = admit("one");
    runs[0]!.resolve(TURN_OVER);
    await flush();
    assert.deepEqual(conversation.historyView().settlements, [], "it waits for the sweep");
    admit("two");
    await flush();
    assert.equal(runs.length, 1, "the next Submission queues behind it");
    assert.deepEqual(conversation.abort(cause, cause && submissionId), { aborted: true });
    await flush();
    const [first, second] = conversation.historyView().settlements;
    assert.deepEqual(first, { submissionId, ...expected });
    assert.equal(second?.outcome, "aborted", "the queued one never ran: aborted for every cause");
  }
});

test("a sweep with the cause `pick` while the run still runs: ended, and the run's later end changes nothing (ADR-0024)", async () => {
  const { conversation, runs, admit } = scripted();
  const { submissionId } = admit("one");
  assert.deepEqual(conversation.abort("pick", submissionId), { aborted: true });
  runs[0]!.resolve(TURN_OVER);
  await flush();
  assert.deepEqual(conversation.historyView().settlements, [{ submissionId, outcome: "ended", usage: ZEROS }]);
  admit("again");
  await flush();
  assert.equal(runs.length, 2, "the seat is free");
});

test("no sweep within the wait: the Submission settles aborted, and says that no sweep came (ADR-0024)", async () => {
  const { conversation, runs, admit } = scripted(20);
  const { submissionId } = admit("one");
  runs[0]!.resolve(TURN_OVER);
  // A slow computer runs the wait's timer late: wait for the Settlement, with a generous bound.
  for (const end = Date.now() + 10_000; conversation.historyView().settlements.length === 0 && Date.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(conversation.historyView().settlements, [
    {
      submissionId,
      outcome: "aborted",
      error: { type: SUBMISSION_ABORTED, message: NO_SWEEP_MESSAGE },
      usage: ZEROS,
    },
  ]);
  assert.deepEqual(conversation.abort("pick", submissionId), { aborted: false }, "a late sweep finds nothing to end");
});

test("a cause `pick` that names another Submission, or none, is not about the running one: aborted (ADR-0024)", async () => {
  for (const named of ["s-elsewhere", undefined]) {
    const { conversation, runs, admit } = scripted();
    const { submissionId } = admit("one");
    runs[0]!.resolve(TURN_OVER);
    await flush();
    assert.deepEqual(conversation.abort("pick", named), { aborted: true });
    assert.deepEqual(conversation.historyView().settlements, [
      { submissionId, outcome: "aborted", error: { type: SUBMISSION_ABORTED }, usage: ZEROS },
    ]);
  }
});

test("a memory kill while the Submission waits for its sweep is not put on the stream: its run has ended (ADR-0062)", async () => {
  const { conversation, runs, admit } = scripted();
  const { submissionId } = admit("one");
  runs[0]!.resolve(TURN_OVER);
  await flush();
  assert.equal(
    conversation.reportMemoryLimit({ id: "k-1", at: "2026-12-15T10:00:00.000Z", peak: "1.9Gi", limit: "2Gi" }),
    false,
  );
  conversation.abort("pick", submissionId);
});

test("a restart while the Submission waits for its sweep: the rebuild settles it aborted, as the end of the wait does (ADR-0024, ADR-0031)", async () => {
  const lines = { admitted: [] as string[], over: [] as string[], log: [] as StreamEvent[] };
  const recorder = {
    admitted: (id: string) => void lines.admitted.push(id),
    appended: (event: StreamEvent) => void lines.log.push(event),
    said: () => {},
    over: (id: string) => void lines.over.push(id),
  };
  const runs: ScriptedRun[] = [];
  const conversation = new Conversation(
    "coder",
    "iid-1",
    (submission, signal) =>
      new Promise<void | typeof TURN_OVER>((resolve, reject) =>
        runs.push({ message: submission.message, submission, signal, resolve, reject }),
      ),
    recorder,
    { sweepWaitMs: 60_000 },
  );
  const over = conversation.admit({ message: "one", definition: CODER });
  runs[0]!.resolve(TURN_OVER);
  await flush();
  const cut = conversation.admit({ message: "two", definition: CODER });
  // The process stops here: no sweep, no end of the wait.
  const rebuilt = Conversation.rebuilt(
    {
      agentName: "coder",
      instanceId: "iid-1",
      admitted: lines.admitted,
      over: lines.over,
      log: lines.log,
      messages: [],
      settlements: [],
    },
    async () => {},
  );
  assert.deepEqual(
    rebuilt
      .historyView()
      .settlements.map((s) => ({ submissionId: s.submissionId, outcome: s.outcome, type: s.error?.type })),
    [
      { submissionId: over.submissionId, outcome: "aborted", type: SUBMISSION_ABORTED },
      { submissionId: cut.submissionId, outcome: "failed", type: "harness_restarted" },
    ],
  );
  assert.equal(rebuilt.historyView().settlements[0]!.error?.message, NO_SWEEP_MESSAGE);
  conversation.abort();
});

test("abort on an idle conversation answers { aborted: false }", async () => {
  const { conversation, runs, admit } = scripted();
  assert.deepEqual(conversation.abort(), { aborted: false });
  admit("one");
  runs[0]!.resolve();
  await flush();
  assert.deepEqual(conversation.abort(), { aborted: false }, "everything settled is idle again");
});

test("a signal-caused rejection settles aborted exactly once, never failed", async () => {
  let calls = 0;
  const conversation = new Conversation("coder", "iid-1", (_submission, signal) => {
    calls++;
    return new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("run torn down")));
    });
  });
  const { submissionId } = conversation.admit({ message: "one", definition: CODER });
  conversation.abort();
  await flush();
  assert.deepEqual(conversation.historyView().settlements, [
    { submissionId, outcome: "aborted", error: { type: SUBMISSION_ABORTED }, usage: ZEROS },
  ]);
  // The swept turn wound down, so a post-abort admission is first unsettled and runs.
  conversation.admit({ message: "again", definition: CODER });
  await flush();
  assert.equal(calls, 2);
});

test("offsets are monotone: each nextOffset reads exactly what landed after it", async () => {
  const { conversation, runs, admit } = scripted();
  const { offset } = admit("one");

  conversation.appendMessage({ role: "user", text: "one" });
  conversation.appendMessage({ role: "assistant", text: "hi" });
  const view = conversation.updatesView(offset);
  assert.equal(view.events.length, 2);
  assert.equal(view.upToDate, true);
  assert.equal(conversation.updatesView(view.nextOffset).events.length, 0);

  runs[0]!.resolve();
  await flush();
  const tail = conversation.updatesView(view.nextOffset);
  assert.equal(tail.events.length, 1, "only the settlement landed after nextOffset");
  assert.equal(tail.events[0]!.type, "submission-settled");
  assert.notEqual(tail.nextOffset, view.nextOffset);
});

test("a parked long-poll wakes on settlement", async () => {
  const { conversation, runs, admit } = scripted();
  const { offset } = admit("one");
  const parked = conversation.waitForEvent(offset, 60_000);
  runs[0]!.resolve();
  const view = await parked;
  assert.equal(view.events.length, 1);
  assert.equal(view.events[0]!.type, "submission-settled");
});

test("a long-poll with events already past the offset answers immediately", async () => {
  const { conversation } = scripted();
  conversation.appendMessage({ role: "assistant", text: "already here" });
  const view = await conversation.waitForEvent("0", 60_000);
  assert.equal(view.events.length, 1);
});

test("a long-poll that times out answers empty with the same offset — the 204", async () => {
  const { conversation } = scripted();
  const view = await conversation.waitForEvent("0", 20);
  assert.deepEqual(view, { events: [], nextOffset: "0", upToDate: true });
});

test("historyView carries the wire shape: settlements are the contract, messages best-effort", async () => {
  const { conversation, runs, admit } = scripted();
  const { submissionId } = admit("one");
  conversation.appendMessage({ role: "user", text: "one" });
  conversation.appendMessage({ role: "assistant", text: "done" });
  runs[0]!.resolve();
  await flush();
  assert.deepEqual(conversation.historyView(), {
    v: 1,
    conversationId: "iid-1",
    offset: "3",
    messages: [
      { role: "user", text: "one" },
      { role: "assistant", text: "done" },
    ],
    settlements: [{ submissionId, outcome: "completed", usage: ZEROS }],
  });
});

test("stream chunks carry the flue-lineage envelope the retiring SDK validates (ADR-0027 migration)", async () => {
  // The phased migration's safety property — an old Orchestrator drives the new image — holds
  // only while every updates-view element passes `@flue/sdk`'s chunk validator: a known flat
  // `type`, a `conversationId`, and a numeric `position` on every chunk.
  const { conversation, runs, admit } = scripted();
  const { offset, submissionId } = admit("one");
  conversation.appendMessage({ role: "assistant", text: "hi" });
  runs[0]!.resolve();
  await flush();
  const events = conversation.updatesView(offset).events;
  assert.deepEqual(events, [
    {
      type: "message-appended",
      conversationId: "iid-1",
      position: { batch: 0, index: 0 },
      message: { id: "m-1", role: "assistant", parts: [{ type: "text", text: "hi", state: "done" }] },
    },
    {
      type: "submission-settled",
      conversationId: "iid-1",
      position: { batch: 1, index: 0 },
      submissionId,
      outcome: "completed",
      usage: ZEROS,
    },
  ]);
});

test("a Turn that was over before it started settles aborted, never failed (ADR-0026)", async () => {
  const { conversation, runs, admit } = scripted();
  const { offset, submissionId } = admit("one");
  runs[0]!.reject(new TurnOverError("no live surface"));
  await flush();
  assert.deepEqual(settlementEvents(conversation, offset), [
    { submissionId, outcome: "aborted", error: { type: SUBMISSION_ABORTED, message: "no live surface" } },
  ]);
});

test("a guard kill lands on the stream of a conversation whose Submission is running, and no other (ADR-0062)", async () => {
  const { conversation, runs, admit } = scripted();
  const kill = { id: "k-1", at: "2026-12-15T10:00:00.000Z", peak: "1.9Gi", limit: "2Gi" };
  // Idle: no Submission was running, and no wait could read it — nothing is appended.
  assert.equal(conversation.reportMemoryLimit(kill), false);
  assert.deepEqual(conversation.updatesView("0").events, []);
  const { offset } = admit("one");
  assert.equal(conversation.reportMemoryLimit(kill), true);
  assert.deepEqual(conversation.updatesView(offset).events, [
    {
      type: "memory-limit",
      conversationId: "iid-1",
      position: { batch: 0, index: 0 },
      id: "k-1",
      at: "2026-12-15T10:00:00.000Z",
      peak: "1.9Gi",
      limit: "2Gi",
    },
  ]);
  runs[0]!.resolve();
  await flush();
  // …and it is not in the history view: that view is what was SAID, and the settlement.
  assert.deepEqual(conversation.historyView().messages, []);
});

test("a guard kill after the sweep settled the running Submission is not on its stream: no wait reads past a Settlement (ADR-0062)", async () => {
  const { conversation, admit } = scripted();
  const { offset } = admit("one");
  conversation.abort();
  // The run still winds down — `active` stays set until it returns — but its Settlement is on the
  // stream, and the wait that followed it has stopped reading.
  assert.equal(
    conversation.reportMemoryLimit({ id: "k-1", at: "2026-12-15T10:00:00.000Z", peak: "1.9Gi", limit: "2Gi" }),
    false,
  );
  assert.deepEqual(
    conversation.updatesView(offset).events.map((event) => event.type),
    ["submission-settled"],
  );
});

test("a settlement carries the sum of the Usage that its run reported; one whose model never answered carries zeros (ADR-0027)", async () => {
  const answers = [
    { input: 40, output: 20, cacheRead: 60, cacheWrite: 0, cost: 0.0015 },
    { input: 50, output: 30, cacheRead: 90, cacheWrite: 10, cost: 0.0025 },
  ];
  const conversation = new Conversation("coder", "iid-1", async (submission, _signal, seat) => {
    if (submission.message === "spend") for (const usage of answers) seat?.spent(usage);
  });
  const spent = conversation.admit({ message: "spend", definition: CODER });
  const quiet = conversation.admit({ message: "quiet", definition: CODER });
  await conversation.idle();
  const [first, second] = conversation.historyView().settlements;
  assert.equal(first!.submissionId, spent.submissionId);
  assert.deepEqual(first!.usage, { input: 90, output: 50, cacheRead: 150, cacheWrite: 10, cost: 0.004 });
  assert.equal(second!.submissionId, quiet.submissionId);
  assert.deepEqual(second!.usage, ZEROS, "no model answer: zeros");
  const streamed = conversation.updatesView("0").events.find((e) => e.type === "submission-settled");
  assert.deepEqual(streamed?.type === "submission-settled" ? streamed.usage : undefined, first!.usage);
});

test("a rebuilt conversation holds each message's text once, as a live one does (ADR-0031)", () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const heap = () => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };
  const root = mkdtempSync(join(tmpdir(), "jr2-rebuilt-"));
  const MiB = 1024 * 1024;
  const count = 16;
  try {
    const recorder = startRecord(root, "coder", "iid-1", (err) => {
      throw err;
    });
    const live = new Conversation("coder", "iid-1", async () => {}, recorder);
    for (let i = 0; i < count; i++) live.appendMessage({ role: "assistant", text: `${"x".repeat(MiB)}${i}` });
    // The record that the rebuild reads goes out of scope with this function, as at a boot.
    const rebuild = () => Conversation.rebuilt(readRecord(conversationDir(root, "coder", "iid-1")), async () => {});
    const before = heap();
    const rebuilt = rebuild();
    const grew = heap() - before;
    assert.equal(rebuilt.historyView().messages.length, count);
    assert.equal(rebuilt.historyView().messages[3]!.text, `${"x".repeat(MiB)}3`);
    // The text is 16 MiB. Two copies would be 32 MiB.
    assert.ok(grew < 1.5 * count * MiB, `the rebuild took ${(grew / MiB).toFixed(1)} MiB for ${count} MiB of text`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── a held Settlement (a guest harness's usage, ADR-0086) ──────────────────

/** A Conversation whose one run holds its Settlement, at most `boundMs`, and reports its usage
 * when the test says. */
function holding(boundMs = 60_000) {
  let seat: SubmissionSeat | undefined;
  let release: (() => void) | undefined;
  let end: ((value?: typeof TURN_OVER) => void) | undefined;
  const conversation = new Conversation("coder", "iid-1", (_submission, _signal, s) => {
    seat = s;
    release = s!.holdSettlement(boundMs);
    return new Promise<void | typeof TURN_OVER>((resolve) => (end = resolve));
  });
  const usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.5 };
  return {
    conversation,
    report: () => (seat!.spent(usage), release!()),
    /** The run says that its Usage was lost (`SubmissionSeat.lost`). */
    lost: (reason?: string) => seat!.lost(reason),
    release: () => release!(),
    end: (value?: typeof TURN_OVER) => end!(value),
    /** The run waits only on its pick's answer (ADR-0031). */
    onPick: () => seat!.waiting(true),
    cut: () => seat!.cut,
    usage,
  };
}

test("a drain's cut of a run that holds its Settlement waits for its usage, and the drain waits for the cut (ADR-0031, ADR-0086)", async () => {
  const h = holding();
  const { submissionId } = h.conversation.admit({ message: "go", definition: CODER });
  const queued = h.conversation.admit({ message: "next", definition: CODER });
  await flush();
  h.onPick();
  let drained = false;
  const drain = h.conversation.drain().then(() => (drained = true));
  assert.equal(h.cut().aborted, true, "the run hears the cut");
  await flush();
  const cut = { type: "harness_restarted", message: SUBMISSION_CUT_MESSAGE };
  assert.deepEqual(
    h.conversation.historyView().settlements,
    [{ submissionId: queued.submissionId, outcome: "failed", error: cut, usage: ZEROS }],
    "the queued one settles at once; the cut one waits for its usage",
  );
  assert.equal(drained, false, "the drain waits for the held Settlement");
  h.report();
  await drain;
  assert.deepEqual(h.conversation.historyView().settlements[1], {
    submissionId,
    outcome: "failed",
    error: cut,
    usage: h.usage,
  });
});

test("a held cut settles after the bound when the run reports nothing, with no usage: it is not known", async () => {
  const h = holding(20);
  const { submissionId } = h.conversation.admit({ message: "go", definition: CODER });
  await flush();
  h.onPick();
  await h.conversation.drain();
  assert.deepEqual(h.conversation.historyView().settlements, [
    {
      submissionId,
      outcome: "failed",
      error: { type: "harness_restarted", message: SUBMISSION_CUT_MESSAGE },
      usageUnknown: "the run did not report its Usage within 20 ms of its sweep",
    },
  ]);
});

test("a sweep of a run that holds its Settlement settles with the sweep's outcome once the run reports its usage", async () => {
  const h = holding();
  const { submissionId } = h.conversation.admit({ message: "go", definition: CODER });
  await flush();
  h.conversation.abort("pick", submissionId);
  assert.deepEqual(h.conversation.historyView().settlements, [], "held until the usage is reported");
  h.report();
  assert.deepEqual(h.conversation.historyView().settlements, [{ submissionId, outcome: "ended", usage: h.usage }]);
  h.end(TURN_OVER);
  await h.conversation.idle();
  assert.equal(h.conversation.historyView().settlements.length, 1);
});

test("a held Settlement settles when its run ends, or after the bound, with the sweep's outcome", async () => {
  const ended = holding();
  const a = ended.conversation.admit({ message: "go", definition: CODER });
  await flush();
  ended.conversation.abort();
  ended.end();
  await ended.conversation.idle();
  assert.deepEqual(ended.conversation.historyView().settlements, [
    { submissionId: a.submissionId, outcome: "aborted", error: { type: SUBMISSION_ABORTED }, usage: ZEROS },
  ]);

  const bound = holding(20);
  const b = bound.conversation.admit({ message: "go", definition: CODER });
  await flush();
  bound.conversation.abort("pick", b.submissionId);
  await new Promise((resolve) => setTimeout(resolve, 60));
  // The bound ended the hold before the run reported: the Usage is not known, so no `usage`, and
  // the Settlement says why.
  assert.deepEqual(bound.conversation.historyView().settlements, [
    {
      submissionId: b.submissionId,
      outcome: "ended",
      usageUnknown: "the run did not report its Usage within 20 ms of its sweep",
    },
  ]);
  bound.end(TURN_OVER);
  await bound.conversation.idle();
});

test("the hold of a guest harness's Turn is longer than the grace and every try of the withdraw, so a sweep's Settlement carries the usage (ADR-0086)", async (t) => {
  // proxy answers the withdraw after it drains the Turn's requests, at most PROXY_DRAIN_MS. The
  // withdraw starts at most a grace after the sweep, and its tries end within WITHDRAW_MS.
  assert.ok(WITHDRAW_MS > PROXY_DRAIN_MS, "a withdraw's first try waits longer than proxy's drain");
  const hold = settleHoldMs(END_GRACE_MS, WITHDRAW_MS);
  assert.ok(hold > END_GRACE_MS + WITHDRAW_MS);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = holding(hold);
  const { submissionId } = h.conversation.admit({ message: "go", definition: CODER });
  await flush();
  h.conversation.abort();
  // The last moment at which a withdraw ends: the grace, then all the withdraw's time.
  t.mock.timers.tick(END_GRACE_MS + WITHDRAW_MS);
  assert.deepEqual(h.conversation.historyView().settlements, [], "still held");
  h.report();
  assert.deepEqual(h.conversation.historyView().settlements, [
    { submissionId, outcome: "aborted", error: { type: SUBMISSION_ABORTED }, usage: h.usage },
  ]);
  h.end();
});

test("a Turn whose Usage was lost (a withdraw that failed) settles with no usage: it is not known (ADR-0086)", async () => {
  const h = holding();
  const { submissionId } = h.conversation.admit({ message: "go", definition: CODER });
  await flush();
  h.conversation.abort();
  h.lost("proxy gave no count of the Turn");
  h.release();
  assert.deepEqual(h.conversation.historyView().settlements, [
    {
      submissionId,
      outcome: "aborted",
      error: { type: SUBMISSION_ABORTED },
      usageUnknown: "proxy gave no count of the Turn",
    },
  ]);
  h.end();
  await h.conversation.idle();
});

test("a Settlement's `byModel` is the sum of each model's Usage, and a Usage of zeros has none (ADR-0087)", async () => {
  const a = { input: 40, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.25 };
  const b = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.5 };
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const conversation = new Conversation("coder", "iid-1", async (submission, _signal, seat) => {
    if (submission.message === "two") {
      seat?.spent({ ...a, byModel: { "p/x": a } });
      seat?.spent({ ...b, byModel: { "p/x": b, other: b } });
    } else seat?.spent({ ...zero, byModel: { "p/x": zero } });
  });
  conversation.admit({ message: "two", definition: CODER });
  conversation.admit({ message: "zero", definition: CODER });
  await conversation.idle();
  const [two, none] = conversation.historyView().settlements;
  assert.deepEqual(two!.usage, {
    input: 50,
    output: 25,
    cacheRead: 2,
    cacheWrite: 1,
    cost: 0.75,
    byModel: { "p/x": { input: 50, output: 25, cacheRead: 2, cacheWrite: 1, cost: 0.75 }, other: b },
  });
  assert.deepEqual(none!.usage, ZEROS);
});

test("a rebuilt Submission that waited for its sweep settles with no usage: its Usage was lost with the process (ADR-0031)", async () => {
  const root = mkdtempSync(join(tmpdir(), "jr2-over-"));
  try {
    const recorder = startRecord(root, "coder", "iid-1", (err) => {
      throw err;
    });
    const live = new Conversation(
      "coder",
      "iid-1",
      async (_submission, _signal, seat) => {
        seat?.spent({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.1 });
        return TURN_OVER;
      },
      recorder,
      { sweepWaitMs: 60_000 },
    );
    const { submissionId } = live.admit({ message: "one", definition: CODER });
    await flush();
    const rebuilt = Conversation.rebuilt(readRecord(conversationDir(root, "coder", "iid-1")), async () => {});
    assert.deepEqual(rebuilt.historyView().settlements, [
      {
        submissionId,
        outcome: "aborted",
        error: { type: SUBMISSION_ABORTED, message: NO_SWEEP_MESSAGE },
        usageUnknown:
          "the Harness restarted while the Submission ran, and its Usage was in the Harness that ran it (ADR-0031)",
      },
    ]);
    // The live one ends its wait, so no timer outlives the test.
    live.abort();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- the Workspace's figures, and the errors of ADR-0087 ------------------------------------------

/** A Conversation with a report and a count of the runs' ends, whose turns the test settles. */
function reporting(report: () => WorkspaceReport) {
  const runs: ScriptedRun[] = [];
  const order: string[] = [];
  const conversation = new Conversation(
    "coder",
    "iid-1",
    (submission, signal) =>
      new Promise<void | typeof TURN_OVER>((resolve, reject) =>
        runs.push({ message: submission.message, submission, signal, resolve, reject }),
      ),
    undefined,
    {
      boot: "boot-1",
      report: () => {
        order.push("report");
        return report();
      },
      turnEnded: () => void order.push("turnEnded"),
    },
  );
  return { conversation, runs, order };
}

test("each Settlement carries the Workspace's report as it is when it settles, and each run's end asks for new figures first (ADR-0087)", async () => {
  let n = 0;
  const report = (): WorkspaceReport => ({
    at: `2026-12-14T10:00:0${n}Z`,
    memory: { peakBytes: 100 + n, containerLimitBytes: 1000 },
    refusals: { boot: "p1", egress: n++, dns: 0, dialGuard: 0 },
  });
  const r = reporting(report);
  r.conversation.admit({ message: "one", definition: CODER });
  r.conversation.admit({ message: "two", definition: CODER });
  r.conversation.admit({ message: "three", definition: CODER });
  await flush();
  r.runs[0]!.resolve();
  await flush();
  r.runs[1]!.reject(new Error("boom"));
  await flush();
  r.conversation.abort();
  await flush();
  const settled = r.conversation.historyView().settlements;
  assert.deepEqual(
    settled.map((x) => [x.outcome, x.report?.refusals?.egress]),
    [
      ["completed", 0],
      ["failed", 1],
      ["aborted", 2],
    ],
  );
  assert.deepEqual(settled[0]!.report?.memory, { peakBytes: 100, containerLimitBytes: 1000 });
  assert.deepEqual(r.order.slice(0, 2), ["turnEnded", "report"], "the run's end asks first; nothing waits for it");
  // The stream carries the same report.
  const streamed = r.conversation
    .updatesView("0")
    .events.filter((e) => e.type === "submission-settled")
    .map((e) => (e.type === "submission-settled" ? e.report : undefined));
  assert.deepEqual(
    streamed,
    settled.map((x) => x.report),
  );
});

test("a report that throws, or a turnEnded that throws, never stops a Settlement (ADR-0087)", async () => {
  const conversation = new Conversation("coder", "iid-1", async () => {}, undefined, {
    report: () => {
      throw new Error("no figures");
    },
    turnEnded: () => {
      throw new Error("no proxy");
    },
  });
  conversation.admit({ message: "one", definition: CODER });
  await conversation.idle();
  assert.deepEqual(
    conversation.historyView().settlements.map((x) => [x.outcome, x.report]),
    [["completed", undefined]],
  );
});

test("a Conversation with no report (the Instance Harness) settles with none (ADR-0087)", async () => {
  const conversation = new Conversation("decider", "iid-1", async () => {});
  conversation.admit({ message: "one", definition: CODER });
  await conversation.idle();
  assert.equal(conversation.historyView().settlements[0]!.report, undefined);
});

test("a Turn that failed on its provider settles failed with `provider`, its limit as the turn says (ADR-0087)", async () => {
  const { conversation, runs, admit } = scripted();
  admit("one");
  admit("two");
  await flush();
  runs[0]!.reject(new ProviderError("provider limit (fake/x): 429", true));
  await flush();
  runs[1]!.reject(new ProviderError("500 upstream", false));
  await flush();
  assert.deepEqual(
    conversation.historyView().settlements.map((x) => x.error),
    [
      { type: "submission_failed", message: "provider limit (fake/x): 429", provider: { limit: true } },
      { type: "submission_failed", message: "500 upstream", provider: { limit: false } },
    ],
  );
});

test("a plain failure has no `provider` (ADR-0087)", async () => {
  const { conversation, runs, admit } = scripted();
  admit("one");
  await flush();
  runs[0]!.reject(new Error("the Menu read failed"));
  await flush();
  assert.equal(conversation.historyView().settlements[0]!.error?.provider, undefined);
});

test("a rebuild's harness_restarted Settlement names the new Harness; a drain's cut names none, so two restarts never share a key (ADR-0087)", async () => {
  // The Orchestrator's key of an Instance restart: `restart:instance:<boot>`, or the submissionId.
  const key = (s: Settlement) => (s.error?.boot === undefined ? s.submissionId : `restart:instance:${s.error.boot}`);
  const onPick = (boot: string) => {
    let seat: SubmissionSeat | undefined;
    const conversation = new Conversation(
      "coder",
      "iid-1",
      (_submission, _signal, s) => {
        seat = s;
        return new Promise<void>(() => {});
      },
      undefined,
      { boot },
    );
    return { conversation, waiting: () => seat!.waiting(true) };
  };

  // Restart 1: Harness a cuts a Submission on its pick; another conversation's Submission is lost.
  const a = onPick("boot-a");
  a.conversation.admit({ message: "go", definition: CODER });
  await flush();
  a.waiting();
  await a.conversation.drain();
  const cutA = a.conversation.historyView().settlements[0]!;
  assert.deepEqual(cutA.error, { type: "harness_restarted", message: SUBMISSION_CUT_MESSAGE });

  // Harness b rebuilds the lost one.
  const rebuilt = Conversation.rebuilt(
    { agentName: "coder", instanceId: "iid-1", admitted: ["s-2-a"], over: [], log: [], messages: [], settlements: [] },
    async () => {},
    undefined,
    { boot: "boot-b" },
  );
  const rebuiltB = rebuilt.historyView().settlements[0]!;
  assert.deepEqual(rebuiltB.error, {
    type: "harness_restarted",
    message: "Harness restarted before this Submission settled (ADR-0031)",
    boot: "boot-b",
  });

  // Restart 2: Harness b cuts a Submission on its pick.
  const b = onPick("boot-b");
  b.conversation.admit({ message: "go", definition: CODER });
  await flush();
  b.waiting();
  await b.conversation.drain();
  const cutB = b.conversation.historyView().settlements[0]!;
  assert.equal(cutB.error?.boot, undefined);
  assert.notEqual(key(cutB), key(rebuiltB), "the second restart is not lost under the first one's key");
});
