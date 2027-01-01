// The tap (ADR-0087): its emit never throws to its caller, the metrics count each event, and each
// metric of the table is fed by an event, a level or the Kit version.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import {
  bindRunEvent,
  createTap,
  errorWord,
  httpClass,
  type TapEvent,
  type TapEventType,
} from "../../src/turns/tap.ts";
import { countTap, FEEDS } from "../../src/telemetry/metrics-tap.ts";
import { SPANS } from "../../src/telemetry/trace.ts";
import {
  createMetrics,
  METRICS,
  type LevelSample,
  type MetricDef,
  type MetricName,
} from "../../src/telemetry/metrics.ts";
import { RegistrationTable, type Registration } from "../../src/turns/registration.ts";

const at = Date.parse("2026-12-15T10:00:00.000Z");
const run = { runId: "run-1" };
const w = { workflow: "ticket" };
const turn = { turnId: "4c1d8b0e-2f6a-4b7e-9d3c-5a8f1e2b3c4d", key: "run-1/coder" };
const usage = { input: 100, output: 20, cacheRead: 300, cacheWrite: 4, cost: 0.01 };

/** One event of each member of the union. */
const ONE_OF_EACH: { [T in TapEventType]: Extract<TapEvent, { type: T }> } = {
  "run-started": { type: "run-started", at, ...run, labels: w },
  "run-ended": {
    type: "run-ended",
    at,
    startedAt: at - 90_000,
    cost: 0.5,
    tokens: 12_000,
    starter: "run",
    dispatchedBy: { run: "run-0", effect: "effect-1", key: "item-7" },
    usage: { ...usage, complete: true },
    openReads: 0,
    ...run,
    labels: { ...w, status: "done" },
  },
  "run-usage": { type: "run-usage", at, usage: { ...usage, complete: false }, openReads: 1, ...run, labels: w },
  "state-changed": { type: "state-changed", at, state: "review, build.test", ...run, labels: w },
  "gate-answered": { type: "gate-answered", at, startedAt: at - 600_000, ...run, labels: { ...w, gate: "approve" } },
  "gate-closed": {
    type: "gate-closed",
    at,
    startedAt: at - 600_000,
    gateId: "approve",
    answer: { type: "approve", via: "jwt" },
    ...run,
    labels: { ...w, gate: "approve" },
  },
  "turn-started": {
    type: "turn-started",
    startedAt: at - 30_000,
    restored: false,
    conversation: "run-1/coder",
    model: "anthropic/claude",
    names: { working: ["bash", "read"], menu: ["done"], mcp: ["docs"] },
    ...turn,
    ...run,
    labels: { ...w, agent: "coder" },
  },
  "turn-ended": {
    type: "turn-ended",
    at,
    startedAt: at - 30_000,
    pending: "sub-2",
    ...turn,
    ...run,
    labels: { ...w, agent: "coder", cause: "pick" },
  },
  "turn-nudged": { type: "turn-nudged", at, ...turn, ...run, labels: { ...w, agent: "coder" } },
  "turn-woken": { type: "turn-woken", at, ...turn, ...run, labels: { ...w, agent: "coder" } },
  "turn-rerolled": {
    type: "turn-rerolled",
    at,
    conversation: "run-1/coder-r1",
    ...turn,
    ...run,
    labels: { ...w, agent: "coder" },
  },
  "turn-notice": { type: "turn-notice", at, notice: "memory-limit", ...turn, ...run, labels: { ...w, agent: "coder" } },
  "turn-usage": {
    type: "turn-usage",
    at,
    submissionId: "sub-1",
    usage,
    ...turn,
    ...run,
    labels: { ...w, agent: "coder" },
  },
  settlement: { type: "settlement", ...run, labels: { ...w, agent: "coder", outcome: "ended", error: "none" } },
  usage: {
    type: "usage",
    input: 100,
    output: 20,
    cacheRead: 300,
    cacheWrite: 4,
    cost: 0.01,
    ...run,
    labels: { ...w, agent: "coder", model: "anthropic/claude" },
  },
  "usage-unknown": { type: "usage-unknown", count: 2, ...run, labels: w },
  incident: {
    type: "incident",
    at,
    agent: "coder",
    workspace: "run-1-dev",
    ...run,
    labels: { ...w, kind: "memory-kill" },
  },
  refusals: { type: "refusals", egress: 2, dns: 0, dialGuard: 1, ...run, labels: w },
  "workspace-ready": { type: "workspace-ready", at, startedAt: at - 4_000, ...run, labels: w },
  "workspace-started": {
    type: "workspace-started",
    at,
    startedAt: at - 4_000,
    name: "run-1-dev",
    outcome: "ready",
    ...run,
    labels: w,
  },
  "workspace-placed": {
    type: "workspace-placed",
    at: at - 1_000,
    startedAt: at - 3_000,
    placementStartedAt: at - 4_000,
    name: "run-1-dev",
    on: "node",
    outcome: "placed",
    ...run,
    labels: w,
  },
  "workspace-peak": { type: "workspace-peak", ratio: 0.8, ...run, labels: w },
  "function-started": {
    type: "function-started",
    at,
    startedAt: at - 8_000,
    effectId: "effect-1",
    ...run,
    labels: { ...w, kind: "script" },
  },
  "script-pod-taken": { type: "script-pod-taken", ...run, labels: { ...w, result: "ready" } },
  "function-refused": { type: "function-refused", ...run, labels: { ...w, kind: "query", reason: "request" } },
  "program-ended": {
    type: "program-ended",
    at,
    startedAt: at - 2_000,
    effectId: "effect-1",
    function: "effect-1",
    program: 3,
    nth: 1,
    code: 1,
    ...run,
    labels: { ...w, outcome: "exited" },
  },
  "call-ended": {
    type: "call-ended",
    at,
    startedAt: at - 1_000,
    effectId: "effect-2",
    function: "effect-2",
    request: 1,
    nth: 1,
    name: "page",
    status: 200,
    ...run,
    labels: { ...w, kind: "http", outcome: "response" },
  },
  "read-ended": { type: "read-ended", ...run, labels: { ...w, kind: "look", cause: "timer", outcome: "failed" } },
  "pool-ended": { type: "pool-ended", ...run, labels: { ...w, status: "unread" } },
  "effect-ended": {
    type: "effect-ended",
    at,
    startedAt: at - 2_000,
    effectId: "effect-2",
    slot: "build",
    ...run,
    labels: { ...w, kind: "command", outcome: "exited" },
  },
  "kept-entries": {
    type: "kept-entries",
    runId: "run-1",
    instanceId: "run-1/coder",
    entries: [{ id: "e-1", seq: 1, at: "2026-12-15T10:00:01.000Z", kind: "bash" }],
  },
  "hook-delivery": { type: "hook-delivery", labels: { hook: "github", result: "delivered" } },
  "run-restored": { type: "run-restored", ...run, labels: { outcome: "lost" } },
  "save-failed": { type: "save-failed", ...run, labels: { kind: "record" } },
  "http-response": { type: "http-response", labels: { class: "2xx" } },
};

/** The sample lines of the family `name` whose value is not 0, with no `_created` line. */
function fed(text: string, name: string): string[] {
  return text
    .split("\n")
    .filter(
      (l) =>
        !l.startsWith("#") &&
        l.startsWith(name) &&
        !l.startsWith(`${name}_created`) &&
        !/ 0(\.0)?$/.test(l) &&
        !l.includes('le="'),
    );
}

test("emit with no listener does nothing, and a listener that throws is caught and printed once", () => {
  const lines: string[] = [];
  const tap = createTap((line) => lines.push(line));
  tap.emit(ONE_OF_EACH["run-started"]);
  const heard: string[] = [];
  tap.listen(() => {
    throw new Error("broken");
  });
  const stop = tap.listen((e) => heard.push(e.type));
  assert.doesNotThrow(() => tap.emit(ONE_OF_EACH["run-started"]));
  assert.doesNotThrow(() => tap.emit(ONE_OF_EACH["turn-nudged"]));
  assert.deepEqual(heard, ["run-started", "turn-nudged"]);
  assert.deepEqual(lines, ["jr2.orchestrator action=tap-listener-failed event=run-started error=broken"]);
  stop();
  tap.emit(ONE_OF_EACH["run-started"]);
  assert.equal(heard.length, 2);
});

test("a log that throws does not reach the caller of emit", () => {
  const tap = createTap(() => {
    throw new Error("no log");
  });
  tap.listen(() => {
    throw new Error("broken");
  });
  assert.doesNotThrow(() => tap.emit(ONE_OF_EACH["run-started"]));
});

test("bindRunEvent adds the run's id and its workflow label, and `standing` for a standing run", () => {
  const bound = bindRunEvent({ type: "turn-nudged", at, key: "inst-1", labels: { agent: "coder" } }, "run-9", "ticket");
  assert.deepEqual(bound, {
    type: "turn-nudged",
    at,
    key: "inst-1",
    runId: "run-9",
    labels: { agent: "coder", workflow: "ticket" },
  });
  const standing = bindRunEvent({ type: "state-changed", at, state: "live", labels: {} }, "run-9", "pool", true);
  assert.deepEqual(standing, {
    type: "state-changed",
    at,
    state: "live",
    runId: "run-9",
    labels: { workflow: "pool" },
    standing: true,
  });
});

test("httpClass and errorWord", () => {
  assert.equal(httpClass(200), "2xx");
  assert.equal(httpClass(304), "3xx");
  assert.equal(httpClass(404), "4xx");
  assert.equal(httpClass(503), "5xx");
  assert.equal(errorWord(undefined), "none");
  assert.equal(errorWord({ type: "" }), "none");
  assert.equal(errorWord({ type: "runaway" }), "runaway");
});

test("each member of the tap feeds a metric (FEEDS) or a span (SPANS names it)", () => {
  const spanFeeds = new Set<TapEventType>(SPANS.flatMap((def) => [...def.from, ...def.events.flatMap((e) => e.from)]));
  const metricFeeds = new Set<TapEventType>(
    Object.values(FEEDS).flatMap((feed) => (typeof feed === "object" ? feed.events : [])),
  );
  for (const type of Object.keys(ONE_OF_EACH) as TapEventType[]) {
    assert.ok(metricFeeds.has(type) || spanFeeds.has(type), `${type} feeds no metric and no span`);
  }
  // Each member that a span or a metric names is a member of the union.
  for (const type of [...spanFeeds, ...metricFeeds]) assert.ok(type in ONE_OF_EACH, `${type} is not a member`);
});

test("a member that feeds only spans counts in no metric", () => {
  for (const [type, event] of Object.entries(ONE_OF_EACH)) {
    const named = Object.values(FEEDS).some(
      (feed) => typeof feed === "object" && feed.events.includes(type as TapEventType),
    );
    if (named) continue;
    const alone = createMetrics({ version: "v" });
    const before = alone.text();
    countTap(alone)(event);
    assert.equal(alone.text(), before, `${type} counts in a metric that FEEDS does not name`);
  }
});

test("each metric is fed: by an event of the tap, by a level, or by the Kit version", () => {
  // FEEDS names each metric of the table, and only those.
  assert.deepEqual(Object.keys(FEEDS).sort(), METRICS.map((d) => d.name).sort());
  const metrics = createMetrics({ version: "0.11.0" });
  const tap = createTap();
  tap.listen(countTap(metrics));
  const levels: LevelSample[] = [];
  for (const def of METRICS as readonly MetricDef[]) {
    const feed = FEEDS[def.name as MetricName];
    if (feed === "host-levels" || feed === "process-levels") {
      const labels = Object.fromEntries(def.labels.map((l) => [l, def.words?.[l]?.[0] ?? "x"]));
      levels.push({ metric: def.name as LevelSample["metric"], labels, value: 1 });
    }
  }
  metrics.levels(() => levels);
  for (const event of Object.values(ONE_OF_EACH)) tap.emit(event);
  const text = metrics.text();
  for (const def of METRICS) {
    assert.ok(fed(text, def.name).length > 0, `${def.name} is not fed`);
  }
  // Each event that a metric names feeds it alone: an event of one member feeds each metric that
  // names it.
  for (const [type, event] of Object.entries(ONE_OF_EACH)) {
    const alone = createMetrics({ version: "v" });
    countTap(alone)(event);
    const named = (Object.keys(FEEDS) as MetricName[]).filter((name) => {
      const feed = FEEDS[name];
      return typeof feed === "object" && feed.events.includes(type as TapEventType);
    });
    if (named.length === 0) continue;
    const after = alone.text();
    for (const name of named) assert.ok(fed(after, name).length > 0, `${type} does not feed ${name}`);
  }
});

test("the metrics count an event's numbers: Usage by kind, refusals by reason, durations in seconds", () => {
  const metrics = createMetrics({ version: "v" });
  const count = countTap(metrics);
  count(ONE_OF_EACH.usage);
  count(ONE_OF_EACH.refusals);
  count(ONE_OF_EACH["run-ended"]);
  count({ type: "run-ended", at, ...run, labels: { ...w, status: "lost" } });
  const text = metrics.text();
  const labels = 'workflow="ticket",agent="coder",model="anthropic/claude"';
  assert.deepEqual(fed(text, "jr2_usage_tokens"), [
    `jr2_usage_tokens_total{${labels},kind="cache_read"} 300.0`,
    `jr2_usage_tokens_total{${labels},kind="cache_write"} 4.0`,
    `jr2_usage_tokens_total{${labels},kind="input"} 100.0`,
    `jr2_usage_tokens_total{${labels},kind="output"} 20.0`,
  ]);
  assert.deepEqual(fed(text, "jr2_usage_cost_usd"), [`jr2_usage_cost_usd_total{${labels}} 0.01`]);
  assert.deepEqual(fed(text, "jr2_custodian_refusals"), [
    'jr2_custodian_refusals_total{workflow="ticket",reason="dial_guard"} 1.0',
    'jr2_custodian_refusals_total{workflow="ticket",reason="egress"} 2.0',
  ]);
  assert.deepEqual(
    fed(text, "jr2_run_duration_seconds").filter((l) => l.includes("_sum")),
    ['jr2_run_duration_seconds_sum{workflow="ticket",status="done"} 90.0'],
  );
  // A run with no start known to this process and no Usage counts its end alone.
  assert.ok(fed(text, "jr2_runs_ended").includes('jr2_runs_ended_total{workflow="ticket",status="lost"} 1.0'));
  assert.equal(fed(text, "jr2_run_cost_usd_count").length, 1);
});

test("a duration whose start is after its end, from another process's clock, counts as 0 seconds", () => {
  const metrics = createMetrics({ version: "v" });
  countTap(metrics)({ type: "run-ended", at, startedAt: at + 5_000, ...run, labels: { ...w, status: "done" } });
  const lines = metrics.text().split("\n");
  assert.ok(lines.includes('jr2_run_duration_seconds_sum{workflow="ticket",status="done"} 0.0'));
  assert.ok(lines.includes('jr2_run_duration_seconds_count{workflow="ticket",status="done"} 1'));
  assert.ok(
    lines.includes(
      'jr2_run_duration_seconds_bucket{workflow="ticket",status="done",le="1.0"} 1 # {run_id="run-1"} 0.0 1797328800.000',
    ),
  );
});

test("an observation's exemplar names its run, and its trace only while traces are on and the run is not standing", () => {
  const id = "0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a";
  const ended = (standing: boolean): TapEvent => ({
    type: "turn-ended",
    at,
    startedAt: at - 2_000,
    key: "inst-1",
    runId: id,
    labels: { workflow: "ticket", agent: "coder", cause: "answered" },
    ...(standing ? { standing: true as const } : {}),
  });
  const bucket = (text: string) =>
    text.split("\n").find((l) => l.startsWith("jr2_turn_duration_seconds_bucket") && l.includes(" # {"));
  let on = true;
  const traced = createMetrics({ version: "v" });
  countTap(traced, { traces: () => on })(ended(false));
  assert.match(
    bucket(traced.text())!,
    / # \{trace_id="0b6e0c8e4f0b4c4e9a7a6a1f2d3c4b5a",run_id="[^"]+"\} 2\.0 1797328800\.000$/,
  );
  // Traces off: the run id alone.
  on = false;
  const off = createMetrics({ version: "v" });
  countTap(off, { traces: () => on })(ended(false));
  assert.match(bucket(off.text())!, / # \{run_id="0b6e0c8e-4f0b-4c4e-9a7a-6a1f2d3c4b5a"\} 2\.0 1797328800\.000$/);
  // A standing run sends no span, so its exemplar names no trace.
  on = true;
  const standing = createMetrics({ version: "v" });
  countTap(standing, { traces: () => on })(ended(true));
  assert.match(bucket(standing.text())!, / # \{run_id="[^"]+"\} 2\.0 /);
  // With no function, the run id alone.
  const none = createMetrics({ version: "v" });
  countTap(none)(ended(false));
  assert.ok(!bucket(none.text())!.includes("trace_id"));
});

test("the registration table tells its watch of each delivery, with its type and Caller, after the registration took it", () => {
  const delivered: unknown[] = [];
  const table = new RegistrationTable({
    delivered: (reg, type, caller) => delivered.push([reg.id, type, caller?.via]),
  });
  const taken: unknown[] = [];
  const reg: Registration = {
    address: "run-1/gate/approve",
    runId: "run-1",
    kind: "gate",
    id: "approve",
    defs: new Map([["approve", defineEvent({ name: "approve", input: z.object({ ok: z.boolean() }) })]]),
    deliver: (event) => taken.push(event),
  };
  table.register(reg);
  table.deliver(reg.address, "approve", { ok: true }, { via: "jwt", name: "someone" });
  assert.throws(() => table.deliver(reg.address, "approve", { ok: "no" }));
  assert.throws(() => table.deliver(reg.address, "reject", {}));
  assert.deepEqual(delivered, [["approve", "approve", "jwt"]]);
  assert.equal(taken.length, 1);
});
