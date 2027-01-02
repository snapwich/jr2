// The record of a run as the run page shows it (console/run-record.ts, ADR-0087): a pure function of
// what `GET /runs/:id` gives, so this file drives it with no DOM.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyFrame,
  emptyStore,
  SETTLED_CAP,
  type Frame,
  type RunRecordView,
  type UsageView,
} from "../../console/store.ts";
import type { ConversationRow } from "../../console/conversation.ts";
import {
  clock,
  dayTime,
  droppedLine,
  duration,
  incidentCount,
  incidentGroups,
  memorySize,
  money,
  recordOf,
  rereadSelected,
  REREAD_LIMIT,
  runSteps,
  shownCode,
  shownText,
  usageView,
  workspaceFigures,
} from "../../console/run-record.ts";

const run = (runId: string, status = "active") => ({ runId, workflow: "wf", status, value: "working", children: [] });
const fold = (...frames: Frame[]) => frames.reduce(applyFrame, emptyStore());
/** The frames of a page that the Instance token unlocked. */
const unlocked: Frame[] = [
  { kind: "caller", caller: { via: "token", name: "instance", may: { read: "all" } } },
  { kind: "token", state: "live" },
];

/** One part of a Usage. */
const part = (input: number, output: number, cost: number) => ({ input, output, cacheRead: 0, cacheWrite: 0, cost });

/** A Usage as `GET /runs/:id` gives it. */
const usage = (extra: Partial<UsageView> = {}): UsageView => ({
  ...part(100, 10, 0.00045),
  complete: true,
  by: [{ agent: "coder", model: "stub/model", ...part(100, 10, 0.00045), submissions: 1 }],
  ...extra,
});

/** A selected live run of "wf", read with the Instance token, with `record` on its record. */
const withRecord = (record: RunRecordView | null, status = "active"): ReturnType<typeof fold> =>
  fold(
    { kind: "select", workflow: "wf" },
    ...unlocked,
    { kind: "status", status: run("a", status) },
    { kind: "selectRun", runId: "a" },
    { kind: "record", runId: "a", record },
  );

const RLO = String.fromCodePoint(0x202e);
const LRI = String.fromCodePoint(0x2066);
const PDI = String.fromCodePoint(0x2069);
const FFFD = String.fromCodePoint(0xfffd);

test("shownText removes each direction override and control character, as `jr2 status` does", () => {
  assert.equal(shownText(`evil${RLO}txt.exe`), `evil${FFFD}txt.exe`);
  assert.equal(shownText(`a${LRI}b${PDI}c`), `a${FFFD}b${FFFD}c`);
  assert.equal(shownText("line\nbreak\u001b[2J"), `line${FFFD}break${FFFD}[2J`);
  assert.equal(shownText(String.fromCodePoint(0x2028) + String.fromCodePoint(0x85)), FFFD + FFFD);
  assert.equal(shownText("x".repeat(301)), `${"x".repeat(300)}…`, "cut, and the cut is marked");
  assert.equal(shownText(3), "?", "a value that is not a string");
  assert.equal(shownText("plain"), "plain");
});

test("money gives 4 decimals with a half rounded up, and a cost that rounds to 0 is not $0", () => {
  assert.equal(money(0.00045), "$0.0005", "a sum of floats a little below the half");
  assert.equal(money(0), "$0.0000");
  assert.equal(money(0.00001), "<$0.0001");
  assert.equal(money(1.23456), "$1.2346");
  assert.equal(money(-1), "$?");
  assert.equal(money(Number.NaN), "$?");
  assert.equal(money("1"), "$?");
  // A cost is compared as a number with a tolerance, never as a float's text.
  const sum = (100 * 3 + 10 * 15) / 1e6;
  assert.ok(Math.abs(sum - 0.00045) < 1e-12);
  assert.equal(money(sum), "$0.0005");
  assert.equal(memorySize(2 * 2 ** 30), "2Gi");
  assert.equal(memorySize(512 * 2 ** 20), "512Mi");
  assert.equal(memorySize(-1), "?");
});

test("a large cost and a large count show all their digits, with no exponent", () => {
  assert.equal(money(12.3456), "$12.3456");
  // A float this large holds no exact ten-thousandths: the digits are the float's, never an exponent.
  assert.match(money(1e21), /^\$1000000000000000\d{6}\.\d{4}$/);
  assert.equal(money(1e17), "$100000000000000000.0000");
  assert.equal(usageView(usage({ input: 1e21 }))?.tokens, "1,000,000,000,000,000,000,000 in, 10 out");
});

test("a complete Usage shows its sum, then each Agent with each model it used", () => {
  const figures = { tokens: "100 in, 10 out", cache: "0 read, 0 written", cost: "$0.0005" };
  assert.deepEqual(usageView(usage()), {
    ...figures,
    why: null,
    agents: [{ agent: "coder", models: [{ model: "stub/model", ...figures, submissions: "1" }] }],
    rest: null,
  });
});

test("a Usage that is not complete is a lower bound, and says why", () => {
  const unknown = usageView(usage({ complete: false, unknown: 2 }));
  assert.deepEqual([unknown?.cost, unknown?.why], ["at least $0.0005", "2 Submissions not known"]);
  assert.equal(usageView(usage({ complete: false, unknown: 1 }))?.why, "1 Submission not known");
  assert.equal(usageView(usage({ complete: false }))?.why, "a Settlement is not read yet");
  const tiny = usageView({ ...part(1, 0, 0.000001), complete: false, by: [] });
  assert.equal(tiny?.cost, "more than $0");
  const none = usageView({ ...part(0, 0, 0), complete: false, unknown: 1, by: [] });
  assert.equal(none?.cost, "at least $0.0000");
  assert.deepEqual(none?.agents, []);
  // Each row holds what was counted, so a row has no lower bound.
  assert.equal(unknown?.agents[0]?.models[0]?.cost, "$0.0005");
});

test("the Agents keep the order of the record, one Agent's models together, and the rest is last", () => {
  const view = usageView(
    usage({
      by: [
        { agent: "planner", model: "anthropic/claude-sonnet-5-5", ...part(5000, 1, 0.5), submissions: 2 },
        { agent: "coder", model: "other", ...part(7, 2, 0), submissions: 1 },
        { agent: "planner", model: "other", ...part(1, 1, 0), submissions: 1 },
      ],
      rest: { ...part(3, 3, 0.25), submissions: 4 },
    }),
  );
  assert.deepEqual(
    view?.agents.map((a) => [a.agent, a.models.map((m) => `${m.model}: ${m.tokens}, ${m.cost}, ${m.submissions}`)]),
    [
      ["planner", ["anthropic/claude-sonnet-5-5: 5,000 in, 1 out, $0.5000, 2", "other: 1 in, 1 out, $0.0000, 1"]],
      ["coder", ["other: 7 in, 2 out, $0.0000, 1"]],
    ],
  );
  assert.deepEqual(view?.rest, {
    tokens: "3 in, 3 out",
    cache: "0 read, 0 written",
    cost: "$0.2500",
    submissions: "4",
  });
});

test("a name of the Usage is data: its direction overrides go, and nothing of a bad shape throws", () => {
  const view = usageView(
    usage({ by: [{ agent: `co${RLO}der`, model: `stub/${LRI}m`, ...part(1, 1, 0), submissions: 1 }] }),
  );
  assert.equal(view?.agents[0]?.agent, `co${FFFD}der`);
  assert.equal(view?.agents[0]?.models[0]?.model, `stub/${FFFD}m`);
  assert.equal(usageView(null), null);
  assert.equal(usageView("usage"), null);
  const odd = usageView({ complete: true, input: "x", by: [null, 3, { agent: 5 }], rest: [] });
  const unknown = { tokens: "? in, ? out", cache: "? read, ? written", cost: "$?" };
  assert.deepEqual(odd, {
    ...unknown,
    why: null,
    agents: [{ agent: "?", models: [{ model: "?", ...unknown, submissions: "?" }] }],
    rest: null,
  });
});

test("the Incidents: a memory kill names its peak, its limit and its top processes", () => {
  const groups = incidentGroups([
    {
      kind: "memory-kill",
      at: "2026-12-15T10:00:00Z",
      workspace: "ws",
      agent: "coder",
      peak: "1.9Gi",
      limit: "2Gi",
      top: [
        { name: `node${RLO}`, bytes: 2 ** 30 },
        { name: "sh", bytes: 3 * 2 ** 20 },
      ],
    },
    { kind: "sandbox-lost", at: "t", reason: "deleted", message: "the pod is gone" },
    { kind: "sandbox-replaced", at: "t", message: "its first pod did not start" },
    { kind: "provider-error", at: "t", limit: true },
    { kind: "orchestrator-restart", at: "t" },
    { kind: "a-newer-kind", at: "t" },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.kind, g.agent, g.workspace, g.facts]),
    [
      ["memory-kill", "coder", "ws", `peak 1.9Gi of 2Gi; top node${FFFD} 1Gi, sh 3Mi`],
      ["sandbox-lost", null, null, "reason deleted; the pod is gone"],
      ["sandbox-replaced", null, null, "its first pod did not start"],
      ["provider-error", null, null, "provider limit"],
      ["orchestrator-restart", null, null, ""],
      ["a-newer-kind", null, null, ""],
    ],
  );
  assert.deepEqual(incidentGroups(undefined), []);
  assert.equal(
    droppedLine({ runaway: 2, "memory-kill": 1, "kernel-kill": 0 }),
    "incidents dropped: 1 memory-kill, 2 runaway; the run keeps the newest 50",
  );
  assert.equal(droppedLine({}), null);
});

test("the same Incidents are one group, with the time and the conversation of each", () => {
  const error = (at: string, instanceId?: string, message = "400: no") => ({
    kind: "provider-error",
    agent: "reviewer",
    at,
    limit: false,
    message,
    ...(instanceId ? { instanceId } : {}),
  });
  const incidents = [error("t1", "r/a"), error("t2", "r/b"), error("t3", "r/c", "500: other"), error("t4")];
  const groups = incidentGroups(incidents);
  assert.deepEqual(
    groups.map((g) => [g.facts, g.each.length]),
    [
      ["400: no", 3],
      ["500: other", 1],
    ],
  );
  assert.deepEqual(groups[0]?.each, [
    { at: "t1", instanceId: "r/a" },
    { at: "t2", instanceId: "r/b" },
    { at: "t4", instanceId: null },
  ]);
  assert.equal(incidentCount({ incidents, incidentsDropped: { runaway: 2 } }), 6, "the dropped ones too");
  assert.equal(incidentCount({}), 0);
});

test("a provider's JSON error shows its message; each other text stays as it is", () => {
  const facts = (message: string) => incidentGroups([{ kind: "provider-error", limit: false, message }])[0]?.facts;
  assert.equal(facts('400: {"message":"no such effort","type":"BadRequestError"}'), "400: no such effort");
  assert.equal(facts('429: {"error":{"message":"slow down"}}'), "429: slow down");
  assert.equal(facts('400: {"message":"cut in the mi'), '400: {"message":"cut in the mi');
  assert.equal(facts('400: {"code":7}'), '400: {"code":7}');
  assert.equal(facts("the connection closed"), "the connection closed");
});

test("the steps of a run are in time order, and an Incident that no conversation shows is one", () => {
  const conversation = (id: string, startedAt: string, more: Partial<ConversationRow>): ConversationRow => ({
    agent: "reviewer",
    instanceId: `r/${id}`,
    startedAt,
    open: false,
    bytes: 1,
    cut: false,
    ...more,
  });
  const at = (s: number) => `2026-11-06T10:00:${String(s).padStart(2, "0")}.000Z`;
  const steps = runSteps(
    {
      startedAt: at(0),
      endedAt: at(50),
      functions: [
        { kind: "script", slot: "apply", child: "body", outcome: "returned", at: at(10) },
        { kind: "query", slot: "look", child: "", outcome: "threw", at: at(30) },
      ],
      incidents: [
        { kind: "provider-error", at: at(21), instanceId: "r/1", message: "no" },
        { kind: "orchestrator-restart", at: at(40) },
      ],
    },
    [
      conversation("1", at(20), { title: "Bump one", ended: { cause: "fault", at: at(21) } }),
      conversation("2", at(25), { ended: { cause: "pick", pick: "clear" } }),
      conversation("3", at(45), { open: true }),
    ],
    "done",
  );
  assert.deepEqual(
    steps.map((s) => [s.kind, s.agent ?? null, s.text, s.end, s.tone]),
    [
      ["run", null, "run started", "", "dim"],
      ["effect", null, "apply", "returned", "dim"],
      ["agent", "reviewer", "Bump one", "fault", "bad"],
      ["agent", "reviewer", "", "clear", "ok"],
      ["effect", null, "look", "threw", "bad"],
      ["incident", null, "", "orchestrator-restart", "bad"],
      ["agent", "reviewer", "", "open", "live"],
      ["run", null, "run ended", "done", "ok"],
    ],
  );
  assert.equal(steps[2]?.conversation, "r/1");
  assert.deepEqual(runSteps(undefined, [], null), []);
});

test("times are the reader's: the day by name near today, a duration in two units", () => {
  const now = new Date(2027, 0, 1, 18, 0).getTime();
  const local = (...p: [number, number, number, number, number]) => new Date(...p).toISOString();
  assert.equal(dayTime(local(2027, 0, 1, 9, 5), now), "today 09:05");
  assert.equal(dayTime(local(2026, 11, 31, 23, 59), now), "yesterday 23:59");
  assert.equal(dayTime(local(2026, 11, 12, 17, 33), now), "Dec 12 2026 17:33");
  assert.equal(dayTime(undefined, now), "");
  assert.equal(clock(new Date(2027, 0, 1, 7, 8, 9).toISOString()), "07:08:09");
  assert.equal(clock("not a time"), "");
  assert.deepEqual([0, 45_000, 78_400, 7_500_000, 273_600_000].map(duration), [
    "0 s",
    "45 s",
    "1 m 18 s",
    "2 h 5 m",
    "3 d 4 h",
  ]);
  assert.equal(duration(Number.NaN), null);
});

test("a Workspace's figures: its peak against its limit, and `not final` until the last read", () => {
  assert.deepEqual(
    workspaceFigures([
      { workspace: "ws", at: "t", peakBytes: 512 * 2 ** 20, containerLimitBytes: 2 * 2 ** 30, egressRefusals: 1 },
      { workspace: `w${RLO}s`, at: "t", final: true },
      { workspace: "z", at: "t", egressRefusals: 0, dnsRefusals: 0, dialGuardRefusals: 0 },
    ]),
    [
      { workspace: "ws", memory: "512Mi of 2Gi", refusals: "1 by the Egress list", final: false },
      { workspace: `w${FFFD}s`, memory: "not reported", refusals: "not reported", final: true },
      { workspace: "z", memory: "not reported", refusals: "0", final: false },
    ],
  );
});

test("recordOf keeps the record's parts of a `GET /runs/:id` answer, and null when it has none", () => {
  assert.equal(recordOf({ runId: "a", status: "done" }), null);
  assert.equal(recordOf({ incidents: [], workspaces: [] }), null, "empty lists show nothing");
  assert.equal(recordOf(null), null);
  const record = recordOf({
    usage: usage(),
    incidents: [{ kind: "orchestrator-restart", at: "t" }],
    incidentsDropped: { runaway: 1 },
    workspaces: [{ workspace: "ws", at: "t" }],
    startedAt: "t",
    functions: [],
    context: { secret: true },
  });
  assert.deepEqual(Object.keys(record ?? {}), ["startedAt", "usage", "incidents", "incidentsDropped", "workspaces"]);
});

test("the record is guarded state: it goes with the credential, the selection and the run", () => {
  const live = withRecord({ usage: usage() });
  assert.equal(live.records.size, 1);
  const observer = fold(
    { kind: "select", workflow: "wf" },
    { kind: "status", status: run("a") },
    { kind: "record", runId: "a", record: { usage: usage() } },
  );
  assert.equal(observer.records.size, 0, "no credential folds nothing");
  const stray = applyFrame(live, { kind: "record", runId: "z", record: { usage: usage() } });
  assert.equal(stray.records.has("z"), false, "a run the page does not hold");
  assert.equal(applyFrame(live, { kind: "token", state: "invalid" }).records.size, 0, "a 401 drops it");
  assert.equal(applyFrame(live, { kind: "token", state: "checking" }).records.size, 1, "re-validation keeps it");
  assert.equal(applyFrame(live, { kind: "select", workflow: "other" }).records.size, 0, "a navigation drops it");
  assert.equal(applyFrame(live, { kind: "runs", runs: [] }).records.size, 0, "the run left unseen");
  assert.equal(applyFrame(live, { kind: "gone", runId: "a" }).records.size, 1, "a settled run keeps it");
  assert.equal(applyFrame(live, { kind: "record", runId: "a", record: null }).records.size, 0);
  const other = applyFrame(live, {
    kind: "caller",
    caller: { via: "token", name: "other", may: { read: "all" } },
  });
  assert.equal(other.records.size, 0, "another Caller");
  // A settled run evicted past the cap takes its record with it.
  let s = applyFrame(live, { kind: "gone", runId: "a" });
  for (let i = 0; i < SETTLED_CAP; i++) {
    s = applyFrame(s, { kind: "status", status: run(`r${i}`) });
    s = applyFrame(s, { kind: "gone", runId: `r${i}` });
  }
  assert.equal(s.records.has("a"), false, "evicted with its run");
});

test("the page reads an ended run again only while its record waits for a late fact, and at most REREAD_LIMIT times", () => {
  const ended = (record: RunRecordView) => applyFrame(withRecord(record), { kind: "gone", runId: "a" });
  // Not whole: a Usage that is not complete, or a Workspace's figures that are not final.
  assert.equal(rereadSelected(ended({ usage: usage({ complete: false }) }), 0), true);
  assert.equal(rereadSelected(ended({ usage: usage({ complete: false, unknown: 1 }) }), 0), true);
  assert.equal(rereadSelected(ended({ workspaces: [{ workspace: "ws", at: "t" }] }), 0), true);
  // Whole: nothing more comes.
  assert.equal(rereadSelected(ended({ usage: usage() }), 0), false);
  assert.equal(
    rereadSelected(ended({ usage: usage(), workspaces: [{ workspace: "ws", at: "t", final: true }] }), 0),
    false,
  );
  assert.equal(rereadSelected(ended({ incidents: [{ kind: "orchestrator-restart", at: "t" }] }), 0), false);
  // The bound: a Usage that is not known stays so, and a lost Sandbox has no final read.
  const waits = ended({ usage: usage({ complete: false, unknown: 1 }) });
  assert.equal(rereadSelected(waits, REREAD_LIMIT - 1), true);
  assert.equal(rereadSelected(waits, REREAD_LIMIT), false);
  // A live run is read again at each of its frames, not at a snapshot.
  assert.equal(rereadSelected(withRecord({ usage: usage({ complete: false }) }), 0), false);
  // No selection, or no record known (no credential, or a record with none of it).
  assert.equal(rereadSelected(applyFrame(waits, { kind: "selectRun", runId: null }), 0), false);
  assert.equal(rereadSelected(applyFrame(waits, { kind: "token", state: "invalid" }), 0), false);
});

test("a Script's step has its command lines, each with the end that says something (ADR-0090)", () => {
  const at = "2026-11-06T10:00:00.000Z";
  const programs = [
    { n: 2, program: "git", line: "git status", outcome: "exited", code: 0 },
    { n: 3, program: "npm", line: "npm run 'a b'", outcome: "exited", code: 2 },
    { n: 4, program: "sleep", line: "sleep 9", outcome: "killed", signal: "SIGKILL" },
    { n: 5, program: "old", outcome: "timeout" },
    { n: 6, program: "x", line: "x \u202e" },
  ];
  const step = (outcome: string) =>
    runSteps(
      { functions: [{ kind: "script", slot: "s", child: "", outcome, at, programs, programsDropped: 1 }] },
      [],
      null,
    )[0]!;
  assert.deepEqual(
    step("running").commands!.map((c) => [c.line, c.end, c.tone]),
    [
      ["git status", "", "dim"],
      ["npm run 'a b'", "exit 2", "bad"],
      ["sleep 9", "killed by SIGKILL", "bad"],
      ["old", "timeout", "bad"],
      ["x \ufffd", "running", "live"],
    ],
  );
  assert.equal(step("returned").commands!.at(-1)!.end, "ended with the Script");
  assert.equal(step("returned").older, 1);
});

test("the code of a function shows from the margin, with its lines and its tabs, and with no hidden character", () => {
  assert.equal(shownCode("async ($) => {\r\n    a();\n\n      b();\n  }"), "async ($) => {\n  a();\n\n    b();\n}");
  assert.equal(shownCode("() => {\n\t\tx;\n\t}"), "() => {\n\tx;\n}");
  assert.equal(shownCode("a\u202eb\u0000"), "a\ufffdb\ufffd");
});

test("an Effect's step says how it ended by the fact of its kind, and why it did not do its work (ADR-0067)", () => {
  const ends = [
    { outcome: "response", status: 201, passed: true },
    { outcome: "response", status: 404, passed: false },
    { outcome: "pushed", passed: true },
    { outcome: "refused", passed: false, reason: "the branch moved" },
    { outcome: "exited", code: 2, passed: false },
    { outcome: "killed", signal: "SIGKILL", passed: false },
    { outcome: "settled", status: "failed", passed: false },
    { outcome: "returned", passed: false },
    { outcome: "aborted" },
    { outcome: "running" },
  ];
  const effects = ends.map((end, n) => ({
    kind: "http",
    slot: "s",
    child: "",
    at: `2026-11-06T10:00:0${n}.000Z`,
    ...end,
  }));
  assert.deepEqual(
    runSteps({ effects }, [], null).map((s) => [s.kind, s.end, s.tone, ...(s.why ? [s.why] : [])]),
    [
      ["effect", "201", "dim"],
      ["effect", "404", "bad"],
      ["effect", "pushed", "dim"],
      ["effect", "refused", "bad", "the branch moved"],
      ["effect", "exit 2", "bad"],
      ["effect", "killed by SIGKILL", "bad"],
      ["effect", "failed", "bad"],
      ["effect", "error", "bad"],
      ["effect", "aborted", "dim"],
      ["effect", "running", "live"],
    ],
  );
});
