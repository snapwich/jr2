// The metrics of runs, Gates, Effects, Hook deliveries, restores and saves, and the levels that the
// RunHost gives at a scrape (ADR-0087): the facts that the RunHost and the Hook door tell the tap.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assign, createMachine, fromCallback, setup, spawnChild, type AnyActorRef, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import { boundRun, type Registration, type RunBinding } from "../../src/turns/registration.ts";
import {
  effectEnded,
  gateLabel,
  RunHost,
  runSandboxes,
  runWaiting,
  workspaceCounts,
  type WorkflowDef,
} from "../../src/runs/run-host.ts";
import { attachSandboxParts } from "../../src/authoring/parts.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { fail } from "../../src/turns/fail.ts";
import { createTap, type TapEvent } from "../../src/turns/tap.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import type { EffectRow } from "../../src/effects/effect.ts";
import type { LevelSample } from "../../src/telemetry/metrics.ts";
import { HOOK_BODY_MAX, hookDoor } from "../../src/server/hooks.ts";
import { gitlab } from "../../src/hook-kinds/gitlab.ts";
import { github } from "../../src/hook-kinds/github.ts";
import { secret } from "../../src/effects/http-parts.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import { carry, pool, source } from "../../src/authoring/pool.ts";
import { chartSchema } from "../../src/chart/chart.ts";
import { openBodyWith } from "../../src/chart/open-body-actor.ts";
import { approveDef, mkStore, waitFor } from "../_fixtures.ts";
import { toml } from "../_toml.ts";

/** A tap whose events the test reads. */
function tapped() {
  const tap = createTap();
  const events: TapEvent[] = [];
  tap.listen((e) => events.push(e));
  const of = <T extends TapEvent["type"]>(type: T) =>
    events.filter((e): e is Extract<TapEvent, { type: T }> => e.type === type);
  return { tap, events, of };
}

const hosts: RunHost[] = [];
after(async () => {
  for (const host of hosts) {
    await host.close();
    for (const s of host.list()) await host.stop(s.runId);
  }
});

function hostOf(
  store: SnapshotStore,
  tap: ReturnType<typeof createTap>,
  extra: Partial<ConstructorParameters<typeof RunHost>[0]> = {},
): RunHost {
  const host = new RunHost({ store, tap, ...extra });
  hosts.push(host);
  return host;
}

/** A Workflow that waits at the Gate `gate` for `approve`, then ends `done`. */
function gated(name: string, gate = "go", variant = 0): WorkflowDef {
  const machine = jr2Setup({ events: [approveDef] }).createMachine({
    id: name,
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: gate, input: { gate, accepts: ["approve"] } }, on: { approve: "done" } },
      done: { type: "final" },
      ...(variant > 0 ? { other: {} } : {}),
    },
  });
  return { name, machine, provide: () => ({}) };
}

/** A Machine whose one actor hands the test the run's binding. */
function heldDef(name = "held"): { def: WorkflowDef; binding: () => RunBinding | undefined } {
  let captured: RunBinding | undefined;
  const machine = setup({
    actors: {
      hold: fromCallback(({ system }) => {
        captured = boundRun(system);
      }),
    },
  }).createMachine({ id: name, initial: "holding", states: { holding: { invoke: { src: "hold" } } } });
  return { def: { name, machine, provide: () => ({}) }, binding: () => captured };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

// --- Runs --------------------------------------------------------------------------------------------

test("a run counts its start and its end once, with its time; a registered Workflow starts at 0", async () => {
  const { tap, of } = tapped();
  let clock = 1_000_000;
  const host = hostOf(await mkStore(), tap, { now: () => clock });
  host.register(gated("review"));
  assert.deepEqual([...host.workflowLabels()], ["review"]);

  const { runId } = await host.start("review");
  assert.deepEqual(of("run-started"), [{ type: "run-started", runId, at: 1_000_000, labels: { workflow: "review" } }]);
  clock += 4_000;
  host.sendToGate(runId, "go", { type: "approve" });
  await waitFor(() => host.status(runId) === undefined);
  await settle();
  const ended = of("run-ended");
  assert.equal(ended.length, 1, "one end");
  assert.deepEqual(ended[0], {
    type: "run-ended",
    runId,
    at: 1_004_000,
    startedAt: 1_000_000,
    openReads: 0,
    incidents: 0,
    labels: { workflow: "review", status: "done" },
  });
  assert.equal(ended[0]!.cost, undefined, "no counted Usage: no cost");
  assert.equal(ended[0]!.tokens, undefined);
});

test("a cancelled run ends once, `cancelled`, with the cost and tokens of its counted Usage", async () => {
  const { tap, of } = tapped();
  const host = hostOf(await mkStore(), tap);
  const held = heldDef();
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  held.binding()!.used!(
    "held/coder",
    { streamUrl: "http://h/s", offset: "0", submissionId: "s1", agent: "coder", model: "openai/x" },
    {
      submissionId: "s1",
      outcome: "completed",
      usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, cost: 0.25 },
    },
    { agent: "coder" },
  );
  await settle();
  await host.cancel(runId);
  await settle();
  const ended = of("run-ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.labels.status, "cancelled");
  assert.equal(ended[0]!.cost, 0.25);
  assert.equal(ended[0]!.tokens, 126);
});

test("a run that a defect of its Machine ends counts one end, `error`", async () => {
  const { tap, of } = tapped();
  const machine = jr2Setup({ events: [approveDef] }).createMachine({
    id: "boom",
    initial: "waiting",
    states: {
      waiting: {
        invoke: { src: "gate", id: "go", input: { gate: "go" } },
        on: {
          approve: {
            target: "after",
            actions: () => {
              throw new Error("a defect of the Machine");
            },
          },
        },
      },
      after: {},
    },
  });
  const host = hostOf(await mkStore(), tap, { onRestoreError: () => {} });
  host.register({ name: "boom", machine, provide: () => ({}) });
  const { runId } = await host.start("boom");
  try {
    host.sendToGate(runId, "go", { type: "approve" });
  } catch {
    // The throw of the action may reach the sender.
  }
  await waitFor(() => host.status(runId) === undefined);
  await settle();
  assert.deepEqual(
    of("run-ended").map((e) => e.labels.status),
    ["error"],
  );
});

test("a run that a Failure ends counts one end, `failed`", async () => {
  const { tap, of } = tapped();
  const machine = jr2Setup({ events: [approveDef], actors: { fail: fail() } }).createMachine({
    id: "failing",
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "go", input: { gate: "go" } }, on: { approve: "failing" } },
      failing: { invoke: { src: "fail", input: { reason: "it did not pass" } } },
    },
  });
  const host = hostOf(await mkStore(), tap);
  host.register({ name: "failing", machine, provide: () => ({}) });
  const { runId } = await host.start("failing");
  host.sendToGate(runId, "go", { type: "approve" });
  await waitFor(() => host.status(runId) === undefined);
  await settle();
  assert.deepEqual(
    of("run-ended").map((e) => e.labels.status),
    ["failed"],
  );
});

test("a run that is parked does not end", async () => {
  const { tap, of } = tapped();
  const host = hostOf(await mkStore(), tap);
  host.register(gated("review"));
  const { runId } = await host.start("review");
  await host.stop(runId);
  await settle();
  assert.deepEqual(of("run-ended"), []);
});

// --- Gates -------------------------------------------------------------------------------------------

test("an answer to a Gate counts once, with its time open and its name", async () => {
  const { tap, of } = tapped();
  let clock = 5_000_000;
  const host = hostOf(await mkStore(), tap, { now: () => clock });
  host.register(gated("review", "F-12"));
  const { runId } = await host.start("review");
  clock += 90_000;
  host.sendToGate(runId, "F-12", { type: "approve" });
  await waitFor(() => host.status(runId) === undefined);
  assert.deepEqual(of("gate-answered"), [
    {
      type: "gate-answered",
      runId,
      at: 5_090_000,
      startedAt: 5_000_000,
      labels: { workflow: "review", gate: "F-12" },
    },
  ]);
});

test("a Gate that stays open after an answer counts its first answer only", async () => {
  const { tap, of } = tapped();
  const machine = jr2Setup({ events: [approveDef] }).createMachine({
    id: "again",
    context: { n: 0 },
    initial: "waiting",
    states: {
      waiting: {
        invoke: { src: "gate", id: "go", input: { gate: "go" } },
        on: { approve: { actions: assign({ n: ({ context }) => context.n + 1 }) } },
      },
    },
  });
  const host = hostOf(await mkStore(), tap);
  host.register({ name: "again", machine, provide: () => ({}) });
  const { runId } = await host.start("again");
  host.sendToGate(runId, "go", { type: "approve" });
  host.sendToGate(runId, "go", { type: "approve" });
  await settle();
  assert.equal(of("gate-answered").length, 1);
});

test("a refused answer to a Gate counts nothing", async () => {
  const { tap, of } = tapped();
  const host = hostOf(await mkStore(), tap);
  host.register(gated("review"));
  const { runId } = await host.start("review");
  assert.throws(() => host.sendToGate(runId, "go", { type: "nope" }));
  assert.deepEqual(of("gate-answered"), []);
});

test("the `gate` label: `chart` below an Open body; else a literal of the Machine; else `other`", () => {
  const actor = (parent?: AnyActorRef, logic?: unknown) => ({ _parent: parent, logic }) as unknown as AnyActorRef;
  const body = actor(undefined, { openBody: { lends: {}, allows: {}, ceilings: {} } });
  const reg = (invoker: AnyActorRef): Registration =>
    ({ kind: "gate", id: "go", invokeId: "approval", sender: { party: "gate", id: "approval" }, invoker }) as never;
  assert.equal(gateLabel(reg(actor(actor(body)))), "chart", "an Open body two levels up");
  assert.equal(gateLabel(reg(actor(actor()))), "other", "no Machine shows the invoke id to be a literal");
  const machine = createMachine({
    id: "m",
    initial: "a",
    states: { a: { invoke: { src: "gate", id: "approval", input: { gate: "F-1", accepts: ["x"] } } } },
  });
  assert.equal(gateLabel(reg(actor(undefined, machine))), "F-1", "a plain `setup()` Machine's literal `gate` input");
});

/** A Workflow of three Gates: one with no invoke id and a literal `gate`, one with a literal invoke id
 * and a `gate` that the run computes, and one that `spawnChild` starts with an id that the run
 * computes. */
function threeGates(): WorkflowDef {
  const ev = (name: string) => defineEvent({ name, input: z.object({}) });
  const region = (open: Record<string, unknown>, event: string) => ({
    initial: "open",
    states: { open: { ...open, on: { [event]: "closed" } }, closed: {} },
  });
  const machine = jr2Setup({ events: [ev("fin"), ev("rev"), ev("tick")] }).createMachine({
    id: "three",
    context: ({ input }: { input: { ticket?: unknown } }) => ({ ticket: String(input.ticket) }),
    entry: spawnChild("gate", {
      id: ({ context }: { context: { ticket: string } }) => `ticket-${context.ticket}`,
      input: { accepts: ["tick"] },
    }),
    type: "parallel",
    states: {
      working: region({ invoke: { src: "gate", input: { gate: "finish" } } }, "fin"),
      review: region(
        {
          invoke: {
            src: "gate",
            id: "approval",
            input: ({ context }: { context: { ticket: string } }) => ({ gate: `review-${context.ticket}` }),
          },
        },
        "rev",
      ),
      spawned: region({}, "tick"),
    },
  } as never) as unknown as AnyStateMachine;
  return { name: "three", machine, provide: () => ({}) };
}

test("the `gate` label of a real run: the literal `gate` name, else the invoke id, and `other` for a computed id", async () => {
  const { tap, of } = tapped();
  const host = hostOf(await mkStore(), tap);
  host.register(threeGates());
  const { runId } = await host.start("three", { ticket: "SECRET" });
  await waitFor(() => host.gates(runId).length === 3);
  const names = host
    .gates(runId)
    .map((g) => g.gate)
    .sort();
  assert.deepEqual(names, ["finish", "review-SECRET", "ticket-SECRET"]);
  assert.deepEqual(samples(host.levels(), "jr2_gates_open"), {
    '{"workflow":"three","gate":"finish"}': 1,
    '{"workflow":"three","gate":"approval"}': 1,
    '{"workflow":"three","gate":"other"}': 1,
  });
  host.sendToGate(runId, "finish", { type: "fin" });
  host.sendToGate(runId, "review-SECRET", { type: "rev" });
  host.sendToGate(runId, "ticket-SECRET", { type: "tick" });
  await settle();
  assert.deepEqual(
    of("gate-answered")
      .map((e) => e.labels.gate)
      .sort(),
    ["approval", "finish", "other"],
  );
  assert.ok(!JSON.stringify(of("gate-answered")).includes("SECRET"), "no label holds the run's data");
});

/** A Chart wrapper whose Open body lends only the Gate; its door is `{ chart }`. */
function lendingGate(): AnyStateMachine {
  return jr2Setup({
    types: {} as { context: { chart: unknown } },
    events: [],
    actors: {
      body: openBodyWith({
        lends: { gate: true },
        allows: { models: ["stub/model"], workspace: ["none"] },
        ceilings: { turns: 20, wallClock: "2h", transitions: 5000, fanOut: 4, size: 65536 },
      }),
    },
  }).createMachine({
    on: { "agent.fault": {} },
    id: "lending",
    input: z.object({ chart: chartSchema }),
    context: ({ input }: { input: { chart: unknown } }) => ({ chart: input.chart }),
    initial: "run",
    states: {
      run: {
        invoke: {
          src: "body",
          input: ({ context }: { context: { chart: unknown } }) => ({ chart: context.chart }),
          onDone: "done",
        },
      },
      done: { type: "final" },
    },
  } as never) as unknown as AnyStateMachine;
}

/** A Chart that waits at a Gate for `go`. */
const gateChart = {
  events: { go: { input: { type: "object", properties: {}, additionalProperties: false }, audience: "external" } },
  initial: "wait",
  states: {
    wait: { invoke: { src: "gate", input: { gate: "approve-SECRET" } }, on: { go: "over" } },
    over: { type: "final" },
  },
};

test("the `gate` label of a real Chart run: a Gate in the Chart counts as `chart`, open and answered", async () => {
  const { tap, of } = tapped();
  const host = hostOf(await mkStore(), tap);
  host.register({ name: "lending", machine: lendingGate(), provide: () => ({}) });
  const { runId } = await host.start("lending", { chart: toml(gateChart) });
  await waitFor(() => host.gates(runId).length === 1);
  assert.deepEqual(samples(host.levels(), "jr2_gates_open"), { '{"workflow":"lending","gate":"chart"}': 1 });
  host.sendToGate(runId, host.gates(runId)[0]!.gate, { type: "go" });
  await waitFor(() => host.status(runId) === undefined);
  assert.deepEqual(
    of("gate-answered").map((e) => e.labels),
    [{ workflow: "lending", gate: "chart" }],
  );
});

// --- Effects -----------------------------------------------------------------------------------------

const intent: EffectRow = {
  state: "intent",
  kind: "http",
  slot: "s",
  placement: "instance",
  idempotent: false,
  at: "2026-12-15T10:00:00.000Z",
};
const settledRow = (output: unknown, kind: EffectRow["kind"] = "http"): EffectRow =>
  ({ state: "settled", kind, slot: "s", output, at: "2026-12-15T10:00:02.500Z" }) as EffectRow;
const abortedRow: EffectRow = { state: "aborted", kind: "dispatch", slot: "s", at: "2026-12-15T10:00:01.000Z" };

test("an Effect ends from its intent with its outcome word and its duration", () => {
  assert.deepEqual(effectEnded(intent, settledRow({ outcome: "response", status: 200 }), 0, "fx-1"), {
    type: "effect-ended",
    at: Date.parse("2026-12-15T10:00:02.500Z"),
    startedAt: Date.parse("2026-12-15T10:00:00.000Z"),
    effectId: "fx-1",
    slot: "s",
    labels: { kind: "http", outcome: "response" },
  });
  assert.deepEqual(effectEnded({ ...intent, kind: "dispatch" } as EffectRow, abortedRow, 0, "fx-1")?.labels, {
    kind: "dispatch",
    outcome: "aborted",
  });
});

test("an Effect that ends with no intent has no duration; an output with no outcome word is `other`", () => {
  const refused = effectEnded(undefined, settledRow({ outcome: "refused" }, "command"), 0, "fx-1");
  assert.equal(refused?.type, "effect-ended");
  assert.equal("startedAt" in refused!, false);
  assert.deepEqual(refused?.labels, { kind: "command", outcome: "refused" });
  assert.equal(effectEnded(intent, settledRow({ status: 1 }), 0, "fx-1")?.labels.outcome, "other");
});

test("a second end row and a rewrite of a settled row are no end; an intent is no end", () => {
  assert.equal(effectEnded(abortedRow, settledRow({ outcome: "unknown" }, "dispatch"), 0, "fx-1"), undefined);
  assert.equal(effectEnded(settledRow({ outcome: "pushed" }), settledRow({ outcome: "pushed" }), 0, "fx-1"), undefined);
  assert.equal(effectEnded(undefined, intent, 0, "fx-1"), undefined);
});

test("the binding's ledger write counts an Effect's end once, under the run's label", async () => {
  const { tap, of } = tapped();
  const host = hostOf(await mkStore(), tap);
  const held = heldDef();
  host.register(held.def);
  const { runId } = await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  const binding = held.binding()!;
  binding.recordEffect!("e1", intent);
  binding.recordEffect!("e1", settledRow({ outcome: "response" }));
  binding.recordEffect!("e1", settledRow({ outcome: "response" }));
  const ended = of("effect-ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.runId, runId);
  assert.deepEqual(ended[0]!.labels, { workflow: "held", kind: "http", outcome: "response" });
  assert.equal((ended[0]!.at - ended[0]!.startedAt!) / 1000, 2.5);
});

// --- Hook deliveries ---------------------------------------------------------------------------------

test("each delivery that the Hook door answers counts once, by Hook and result", async () => {
  const { tap, of } = tapped();
  const store = await mkStore();
  const host = hostOf(store, tap);
  const token = "glpat-hook";
  let declared = true;
  const digests: Record<string, string> = { GL: createHash("sha256").update(token).digest("hex") };
  const door = hookDoor({
    host,
    store,
    hooks: () =>
      declared ? { gl: gitlab({ secret: secret("GL") }), gh: github({ secret: secret("GH") }) } : undefined,
    digests: () => digests,
    tap,
  });
  const body = new TextEncoder().encode(
    JSON.stringify({ object_kind: "pipeline", object_attributes: { sha: "w2", status: "failed" }, user: {} }),
  );
  const headers = (t: string) =>
    new Headers({ "x-gitlab-token": t, "idempotency-key": "g1", "content-type": "application/json" });
  assert.equal((await door.deliver("gl", headers(token), body)).status, 200);
  assert.equal((await door.deliver("gl", headers(token), body)).status, 200);
  assert.equal((await door.deliver("gl", headers("wrong"), body)).status, 401);
  assert.equal((await door.deliver("nope", headers(token), body)).status, 404);
  assert.equal((await door.deliver("gl", headers(token), new Uint8Array(HOOK_BODY_MAX + 1))).status, 413);
  const unread = new TextEncoder().encode("not json");
  assert.equal((await door.deliver("gl", headers(token), unread)).status, 400);
  // A `mac` Hook with no Instance Effector to check it.
  const signed = new Headers({
    "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
    "x-github-delivery": "d1",
    "x-github-event": "push",
    "content-type": "application/json",
  });
  assert.equal((await door.deliver("gh", signed, body)).status, 503);
  declared = false;
  assert.equal((await door.deliver("gl", headers(token), body)).status, 503);
  assert.deepEqual(
    of("hook-delivery").map((e) => e.labels),
    [
      { hook: "gl", result: "delivered" },
      { hook: "gl", result: "seen" },
      { hook: "gl", result: "unauthorized" },
      { hook: "unknown", result: "not-declared" },
      { hook: "gl", result: "too-large" },
      { hook: "gl", result: "unreadable" },
      { hook: "gh", result: "unavailable" },
      { hook: "unknown", result: "no-assembly" },
    ],
  );
});

/** A Hook door of one GitLab Hook `gl` over `host`, with the tap; `send` delivers a failed pipeline. */
function pipelineDoor(host: RunHost, store: SnapshotStore, tap: ReturnType<typeof createTap>) {
  const token = "glpat-hook";
  const door = hookDoor({
    host,
    store,
    hooks: () => ({ gl: gitlab({ secret: secret("GL") }) }),
    digests: () => ({ GL: createHash("sha256").update(token).digest("hex") }),
    tap,
  });
  const send = (id: string, sha: string) =>
    door.deliver(
      "gl",
      new Headers({ "x-gitlab-token": token, "idempotency-key": id, "content-type": "application/json" }),
      new TextEncoder().encode(
        JSON.stringify({ object_kind: "pipeline", object_attributes: { sha, status: "failed" }, user: {} }),
      ),
    );
  return send;
}

test("a delivery that a Pool cannot hold counts `hold-full`; one to a standing Pool in its back-off counts `no-live-run`", async () => {
  const { tap, of } = tapped();
  const store = await mkStore();
  const host = hostOf(store, tap);
  host.register({ name: "alerts", machine: alerts(1), provide: () => ({}) });
  host.register({ name: "triage", machine: triage, provide: () => ({}) });
  await host.start("alerts");
  const send = pipelineDoor(host, store, tap);
  assert.equal((await send("g1", "c1")).status, 200, "it runs");
  assert.equal((await send("g2", "c2")).status, 200, "it is held");
  assert.equal((await send("g3", "c3")).status, 429);

  // A standing Pool whose run ended `error` waits out its back-off: no live run hears the delivery.
  const { tap: waitTap, of: waitOf } = tapped();
  const waitStore = await mkStore();
  const waiting = hostOf(waitStore, waitTap, { standing: { backoffMs: () => 60_000 } });
  waiting.register({ name: "alerts", machine: alerts(), provide: () => ({}) });
  waiting.register({ name: "triage", machine: triage, provide: () => ({}) });
  await waiting.keepStanding("publish");
  const run = waiting.list().find((s) => s.workflow === "alerts")!.runId;
  const inner = waiting as unknown as {
    faultUnrouted: (id: string, b: unknown, f: string) => void;
    runs: Map<string, { binding: unknown }>;
  };
  inner.faultUnrouted(run, inner.runs.get(run)!.binding, "a defect");
  assert.equal((await waiting.read(run))?.status, "error");
  assert.equal((await pipelineDoor(waiting, waitStore, waitTap)("w1", "w1")).status, 503);

  assert.deepEqual(
    of("hook-delivery").map((e) => e.labels),
    [
      { hook: "gl", result: "delivered" },
      { hook: "gl", result: "delivered" },
      { hook: "gl", result: "hold-full" },
    ],
  );
  assert.deepEqual(
    waitOf("hook-delivery").map((e) => e.labels),
    [{ hook: "gl", result: "no-live-run" }],
  );
});

// --- Restores and saves --------------------------------------------------------------------------------

test("a restore counts each outcome, and a run that it marks lost or drifted ends there", async () => {
  const store = await mkStore();
  const first = hostOf(store, createTap());
  for (const name of ["kept", "gone", "changed"]) first.register(gated(name));
  const kept = await first.start("kept");
  const gone = await first.start("gone");
  const changed = await first.start("changed");
  for (const s of first.list()) await first.stop(s.runId);

  const { tap, of } = tapped();
  const second = hostOf(store, tap);
  second.register(gated("kept"));
  second.register(gated("changed", "go", 1));
  await second.restore();
  const outcome = (runId: string) =>
    of("run-restored")
      .filter((e) => e.runId === runId)
      .map((e) => e.labels.outcome);
  assert.deepEqual(outcome(kept.runId), ["reattached"]);
  assert.deepEqual(outcome(gone.runId), ["lost"]);
  assert.deepEqual(outcome(changed.runId), ["drifted"]);
  // Each carries its saved start, for its span; the metrics give it no duration.
  assert.deepEqual(
    of("run-ended").map((e) => [e.runId, e.labels.workflow, e.labels.status, typeof e.startedAt]),
    [
      [gone.runId, "gone", "lost", "number"],
      [changed.runId, "changed", "drifted", "number"],
    ],
  );
  assert.deepEqual(of("run-started"), [], "a restore starts no run");
});

test("a restore counts `drifted` for a Chart whose stored text was edited and for an Assembly that the host does not hold", async () => {
  const store = await mkStore();
  const first = hostOf(store, createTap());
  first.register({ name: "lending", machine: lendingGate(), provide: () => ({}) });
  first.register({ ...gated("stamped"), assembly: "a1" });
  const charted = await first.start("lending", { chart: toml(gateChart) });
  const stamped = await first.start("stamped");
  await waitFor(() => first.gates(charted.runId).length === 1);
  for (const s of first.list()) await first.stop(s.runId);
  // The Chart text on the volume is edited: its hash no longer matches its text.
  assert.ok(
    await store.amend(charted.runId, (b) => {
      const blob = b as { snapshot: { children: Record<string, { snapshot: { chart?: string } }> } };
      const body = Object.values(blob.snapshot.children).find((c) => typeof c.snapshot?.chart === "string")!;
      body.snapshot.chart = `tampered = true\n${body.snapshot.chart}`;
      return blob;
    }),
  );

  const { tap, of } = tapped();
  const second = hostOf(store, tap);
  second.register({ name: "lending", machine: lendingGate(), provide: () => ({}) });
  second.register({ ...gated("stamped"), assembly: "a2" });
  const restored = await second.restore();
  assert.deepEqual(restored.drifted.sort(), [charted.runId, stamped.runId].sort());
  const outcome = (runId: string) =>
    of("run-restored")
      .filter((e) => e.runId === runId)
      .map((e) => e.labels.outcome);
  assert.deepEqual(outcome(charted.runId), ["drifted"]);
  assert.deepEqual(outcome(stamped.runId), ["drifted"]);
  const ended = new Map(of("run-ended").map((e) => [e.runId, [e.labels.workflow, e.labels.status]]));
  assert.deepEqual(ended.get(charted.runId), ["lending", "drifted"]);
  assert.deepEqual(ended.get(stamped.runId), ["stamped", "drifted"]);
  assert.equal(of("run-ended").length, 2, "each run ends once");
});

test("a restore that finds the Sandbox gone counts `lost`, with its `sandbox-lost` Incident; a row with no blob counts under `unknown`", async () => {
  const store = await mkStore();
  const first = hostOf(store, createTap());
  first.register(gated("kept"));
  const kept = await first.start("kept");
  await first.stop(kept.runId);
  await store.save("empty", null as never, "live");
  const { tap, of } = tapped();
  const second = hostOf(store, tap, { reconcile: () => false });
  second.register(gated("kept"));
  await second.restore();
  assert.deepEqual(
    of("run-restored").map((e) => e.labels.outcome),
    ["lost", "lost"],
  );
  const ended = new Map(of("run-ended").map((e) => [e.runId, [e.labels.workflow, e.labels.status]]));
  assert.deepEqual(ended.get(kept.runId), ["kept", "lost"]);
  assert.deepEqual(ended.get("empty"), ["unknown", "lost"]);
  assert.deepEqual(
    of("incident").map((e) => [e.runId, e.labels]),
    [[kept.runId, { workflow: "kept", kind: "sandbox-lost" }]],
  );
  const counts = new Map(of("run-ended").map((e) => [e.runId, e.incidents]));
  assert.equal(counts.get(kept.runId), 1, "the Incident that this restore adds is in the count");
  assert.equal(counts.get("empty"), undefined, "no record to count");
});

test("a restore whose reconcile throws counts `failed`", async () => {
  const store = await mkStore();
  const first = hostOf(store, createTap());
  first.register(gated("kept"));
  const kept = await first.start("kept");
  await first.stop(kept.runId);
  const { tap, of } = tapped();
  const second = hostOf(store, tap, {
    reconcile: () => {
      throw new Error("the cluster did not answer");
    },
    onRestoreError: () => {},
  });
  second.register(gated("kept"));
  await second.restore();
  assert.deepEqual(
    of("run-restored").map((e) => e.labels.outcome),
    ["failed"],
  );
  assert.deepEqual(of("run-ended"), []);
});

test("a re-attach that throws at its start counts `failed`, and no Incident or Submission of the run", async () => {
  const store = await mkStore();
  const first = hostOf(store, createTap());
  first.register(gated("kept"));
  const kept = await first.start("kept");
  await first.stop(kept.runId);
  // A saved timer list that is not a list: the start of the restored actor throws.
  assert.ok(await store.amend(kept.runId, (b) => ({ ...(b as object), timers: 5 })));
  const { tap, of } = tapped();
  const second = hostOf(store, tap, { onRestoreError: () => {} });
  second.register(gated("kept"));
  await second.restore();
  assert.deepEqual(
    of("run-restored").map((e) => e.labels.outcome),
    ["failed"],
  );
  assert.deepEqual(of("incident"), []);
  assert.deepEqual(of("usage-unknown"), []);
});

test("a run's save that fails counts `run`; a write of its record that fails counts `record`", async () => {
  const store = await mkStore();
  const { tap, of } = tapped();
  const host = hostOf(store, tap);
  const held = heldDef();
  host.register(held.def);
  const save = store.save.bind(store);
  store.save = () => Promise.reject(new Error("disk full"));
  const errors = console.error;
  console.error = () => {};
  try {
    const { runId } = await host.start("held");
    await waitFor(() => held.binding() !== undefined);
    await settle();
    assert.ok(of("save-failed").some((e) => e.runId === runId && e.labels.kind === "run"));
    store.save = save;
    await host.cancel(runId);
    await settle();
    store.amend = () => Promise.reject(new Error("disk full"));
    held.binding()!.incident!("k1", { kind: "sandbox-lost", at: new Date().toISOString(), reason: "gone-at-restore" });
    await settle();
    assert.ok(of("save-failed").some((e) => e.runId === runId && e.labels.kind === "record"));
  } finally {
    console.error = errors;
    store.save = save;
  }
});

// --- Levels ------------------------------------------------------------------------------------------

/** The value of each sample of `metric`, by its labels as text, added up. */
function samples(levels: LevelSample[], metric: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of levels) {
    if (s.metric !== metric) continue;
    const key = JSON.stringify(s.labels ?? {});
    out[key] = (out[key] ?? 0) + s.value;
  }
  return out;
}

test("levels: the live runs, their open Gates and the oldest, and their open Turns, by Workflow", async () => {
  const { tap } = tapped();
  let clock = 10_000_000;
  const host = hostOf(await mkStore(), tap, { now: () => clock });
  host.register(gated("review"));
  host.register(gated("deploy", "ship"));
  const held = heldDef();
  host.register(held.def);
  assert.deepEqual(samples(host.levels(), "jr2_gate_oldest_open_seconds"), { "{}": 0 }, "no Gate: 0");

  const a = await host.start("review");
  clock += 60_000;
  await host.start("review");
  await host.start("deploy");
  await host.start("held");
  await waitFor(() => held.binding() !== undefined);
  held.binding()!.openTurns!.set("iid-1", { agent: "coder" });
  held.binding()!.openTurns!.set("iid-2", { agent: "coder" });
  clock += 30_000;

  const levels = host.levels();
  assert.deepEqual(samples(levels, "jr2_runs_live"), {
    '{"workflow":"review"}': 2,
    '{"workflow":"deploy"}': 1,
    '{"workflow":"held"}': 1,
  });
  assert.deepEqual(samples(levels, "jr2_gates_open"), {
    '{"workflow":"review","gate":"go"}': 2,
    '{"workflow":"deploy","gate":"ship"}': 1,
  });
  assert.deepEqual(samples(levels, "jr2_gate_oldest_open_seconds"), { "{}": 90 });
  assert.deepEqual(samples(levels, "jr2_turns_open"), { '{"workflow":"held","agent":"coder"}': 2 });
  assert.deepEqual(samples(levels, "jr2_workspaces_live"), {
    '{"workflow":"review"}': 0,
    '{"workflow":"deploy"}': 0,
    '{"workflow":"held"}': 0,
  });
  assert.equal(Object.keys(samples(levels, "jr2_workspaces_waiting")).length, 3);

  host.sendToGate(a.runId, "go", { type: "approve" });
  await waitFor(() => host.status(a.runId) === undefined);
  const after = host.levels();
  assert.deepEqual(samples(after, "jr2_runs_live")['{"workflow":"review"}'], 1);
  assert.deepEqual(samples(after, "jr2_gate_oldest_open_seconds"), { "{}": 30 }, "the oldest now is the second");
});

const finish = defineEvent({ name: "finish", input: z.object({}) });
const triageDoor = z.object({ sha: z.string() });
const triage = jr2Setup({ types: {} as { context: { body: unknown } }, events: [finish] }).createMachine({
  id: "triage",
  input: triageDoor,
  context: ({ input }) => ({ body: input }),
  initial: "waiting",
  states: {
    waiting: { invoke: { src: "gate", id: "ctl" }, on: { finish: "done" } },
    done: { type: "final" },
  },
});
const alerts = (hold?: number) =>
  pool(dispatch("triage", { input: triageDoor, wait: true }), {
    id: "alerts",
    standing: true,
    source: source({
      item: z.object({ sha: z.string() }),
      hooks: { gitlab: { "pipeline.failed": ({ payload }) => carry({ sha: payload.object_attributes.sha }) } },
      ...(hold !== undefined ? { hold } : {}),
    }),
    itemId: (a: { sha: string }) => `alert-${a.sha}`,
    cap: 1,
    itemInput: (a: { sha: string }) => ({ sha: a.sha }),
  });
const pipeline = (delivery: string, sha: string) => ({
  hook: "gl",
  kind: "gitlab",
  key: "pipeline.failed",
  delivery,
  payload: { object_attributes: { sha, status: "failed" } },
  caller: { via: "hook" as const, name: "gl" },
  may: () => true,
});

test("levels: a standing Workflow by its state, the items its live run holds, and no Source Gate", async () => {
  const { tap } = tapped();
  const host = hostOf(await mkStore(), tap);
  host.register({ name: "alerts", machine: alerts(), provide: () => ({}) });
  host.register({ name: "triage", machine: triage, provide: () => ({}) });
  assert.deepEqual(samples(host.levels(), "jr2_standing_workflows"), { '{"state":"waiting"}': 1 });

  await host.keepStanding("boot");
  for (const sha of ["s0", "s1", "s2"]) await host.deliverHook(pipeline(`d-${sha}`, sha));
  await waitFor(() => host.list().filter((s) => s.workflow === "triage").length === 1);
  const levels = host.levels();
  assert.deepEqual(samples(levels, "jr2_standing_workflows"), { '{"state":"live"}': 1 });
  assert.deepEqual(samples(levels, "jr2_pool_held_items"), { '{"workflow":"alerts"}': 2 });
  assert.deepEqual(
    samples(levels, "jr2_gates_open"),
    { '{"workflow":"triage","gate":"ctl"}': 1 },
    "the Pool's Source Gate takes no event of its own: it is not an open Gate",
  );

  const run = host.list().find((s) => s.workflow === "alerts")!.runId;
  await host.cancel(run);
  await settle();
  assert.deepEqual(samples(host.levels(), "jr2_standing_workflows"), { '{"state":"paused"}': 1 });
  assert.deepEqual(samples(host.levels(), "jr2_pool_held_items"), {}, "a paused one's items are in the store only");
});

// --- The Workspaces of a run ---------------------------------------------------------------------------

test("workspaceCounts counts the Workspaces that runWaiting and runSandboxes name, at each depth", () => {
  const plain = createMachine({ id: "plain" });
  const ws = createMachine({ id: "ws" });
  attachSandboxParts(ws, {} as never);
  type Snap = { status: string; value?: unknown; context?: Record<string, unknown>; children?: object };
  const node = (logic: unknown, snap: Snap, children: Record<string, AnyActorRef> = {}) =>
    ({ logic, getSnapshot: () => ({ ...snap, children }) }) as unknown as AnyActorRef;
  const placing = (on?: "node" | "quota") =>
    node(ws, {
      status: "active",
      value: "placing",
      context: on ? { wait: { on, message: "m", since: "s" } } : {},
    });
  const running = (sandbox: string, children: Record<string, AnyActorRef> = {}) =>
    node(ws, { status: "active", value: "running", context: { sandbox } }, children);
  const root = node(
    plain,
    { status: "active", value: "a" },
    {
      ws1: placing("node"),
      ws2: placing("quota"),
      ws3: placing(),
      ws4: running("sb-4"),
      failed: node(plain, { status: "error", value: "a" }, { ws5: placing("node"), ws6: running("sb-6") }),
      inner: node(plain, { status: "active", value: "a" }, { ws7: running("sb-7", { ws8: placing("quota") }) }),
      done: node(ws, { status: "done", value: "running", context: { sandbox: "sb-9" } }),
      callback: node(
        fromCallback(() => {}),
        { status: "active" },
      ),
    },
  );
  const counted = workspaceCounts(root);
  assert.deepEqual(counted, {
    waiting: runWaiting(root.getSnapshot(), (root as unknown as { logic: unknown }).logic).length,
    live: runSandboxes(root).length,
  });
  assert.deepEqual(counted, { waiting: 3, live: 3 });
});

test("workspaceCounts: a Workspace whose Sandbox is made again is live, and does not wait for capacity (ADR-0021)", () => {
  const ws = createMachine({ id: "ws" });
  attachSandboxParts(ws, {} as never);
  const snap = {
    status: "active",
    value: "provisioning",
    context: { sandbox: "sb-1", wait: { on: "replacement", message: "m", since: "s" } },
    children: {},
  };
  const actor = { logic: ws, getSnapshot: () => snap } as unknown as AnyActorRef;
  assert.deepEqual(workspaceCounts(actor), { waiting: 0, live: 1 });
  assert.deepEqual(
    runWaiting(snap, ws).map((w) => w.on),
    ["replacement"],
    "runWaiting names it for a person",
  );
});
