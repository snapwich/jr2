// The run-narrative echo tee (ADR-0023), orchestrator side, driven through a REAL RunHost with a
// real `workspace()` over a fake SandboxPort and a fake echo pusher at the `RunHostOptions.echo`
// seam. What is asserted: the backfilled preamble at workspace attach, the live tee thereafter,
// "markers, not mirrors" (a Turn hosted AT the echo's own target leaves no marker there; a
// remotely-hosted Turn leaves exactly its admission and its pick), the owning-run scope, and the
// fire-and-forget property — an unreachable echo target costs a log line and nothing else. Then
// the outbox alone: a status is a level, so a slow Harness is sent the latest one, not the queue.

import { test } from "node:test";
import { placementKey } from "../../src/cluster/placement-key.ts";
import assert from "node:assert/strict";
import { emit, fromPromise } from "xstate";
import type { EchoEvent } from "@jr2/agent-protocol/wire";
import { doneEvent, requestReviewEvent } from "../_example-events.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { agentActorWith, type AgentRunInput, type MemoryKill } from "../../src/turns/actor.ts";
import { boundRun } from "../../src/turns/registration.ts";
import { workspace, type SandboxPort } from "../../src/authoring/workspace.ts";
import { echoOutbox, RunHost, type RunFeedEvent, type WorkflowDef } from "../../src/runs/run-host.ts";
import { mkStore, MockFlueClient, waitFor } from "../_fixtures.ts";

/** A fake Sandbox backend whose endpoint is unique per Workspace — so two runs' echoes are
 * distinguishable by target, which is what the lineage test needs. */
class EchoSandbox implements SandboxPort {
  provisioned = new Map<string, { runId: string }>();
  leaseIntervalMs = 60_000;
  async place(req: { name: string; runId: string; workflow: string }) {
    this.provisioned.set(req.name, { runId: req.runId });
  }
  async provision(name: string) {
    return { endpoint: `http://${name}.test` };
  }
  async attach(req: { name: string; repos: Array<{ slot: string }> }) {
    const repos = Object.fromEntries(req.repos.map((r) => [r.slot, `/work/${r.slot}`]));
    return { repos };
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
  /** The echo target for one run's Workspace — derived the same way the endpoint was. */
  endpointOf(runId: string): string | undefined {
    for (const [name, rec] of this.provisioned) if (rec.runId === runId) return `http://${name}.test`;
    return undefined;
  }
}

/**
 * The workflow: a `workspace()` whose body runs a LOCAL turn (no endpoint — resolves the
 * enclosing Workspace's Harness ambiently), whose pick emits a note and passes to a REMOTE
 * turn (explicit endpoint — the stub-path stand-in for an Instance-Harness-hosted decisioner),
 * whose pick finishes the run. The port factory is baked into the body's own actors (an inline-
 * invoked machine is out of `provide()`'s reach), one client for every turn — a test tells the
 * turns apart by the Agent each minted iid names (ADR-0057).
 */
function echoDef(client: MockFlueClient): WorkflowDef {
  const body = jr2Setup({
    types: {} as {
      context: { tag: string };
      input: { tag?: string };
      emitted: { type: "note"; message: string };
    },
    events: [doneEvent, requestReviewEvent],
    // TWO Agent slots, one port: the body carries both personas itself (ADR-0049), which is also
    // what lets the two turns be told apart by name on the feed.
    actors: {
      coder: agentActorWith(() => client, { model: "test/model", instructions: "code" }),
      decider: agentActorWith(() => client, { model: "test/model", instructions: "decide" }),
    },
  }).createMachine({
    on: { "workspace.lost": {}, "agent.fault": {} },
    id: "body",
    context: ({ input }) => ({ tag: input.tag ?? "solo" }),
    initial: "local",
    states: {
      local: {
        invoke: { src: "coder", input: { prompt: "code it", cwd: "/work/app/fix" } },
        on: {
          request_review: {
            target: "remote",
            actions: emit(({ context }) => ({ type: "note" as const, message: `review for ${context.tag}` })),
          },
        },
      },
      remote: {
        invoke: {
          src: "decider",
          input: { endpoint: "http://decider.test", prompt: "approve or not", cwd: "/work/app/fix" },
        },
        on: { done: "finished" },
      },
      finished: { type: "final" },
    },
  });
  const wrapped = workspace(body, {
    repos: { app: "https://example.test/app.git" },
  });
  return { name: "echoed", machine: wrapped, provide: () => ({}) };
}

/** One run's admits: every minted iid is run-scoped by construction (ADR-0057), so the run id is
 * the prefix — no fixture has to invent one. */
const admitsOf = (client: MockFlueClient, runId: string): AgentRunInput[] =>
  client.admits.filter((a) => a.instanceId.startsWith(`${runId}/`));

/** The live iid of one run's Turn on the named Agent — the address a delivery goes to. */
const iidOf = (client: MockFlueClient, runId: string, agentName: string): string =>
  admitsOf(client, runId)
    .filter((a) => a.agentName === agentName)
    .at(-1)!.instanceId;

type Push = { endpoint: string; events: EchoEvent[] };

/** A fake echo server at the factory seam: records pushes, optionally refusing every one. */
function fakeEcho(opts: { down?: boolean } = {}) {
  const pushes: Push[] = [];
  const factory = (endpoint: string) => async (events: EchoEvent[]) => {
    if (opts.down) throw new Error("connect ECONNREFUSED (the Workspace pod is gone)");
    pushes.push({ endpoint, events });
  };
  const flat = () => pushes.flatMap((p) => p.events);
  return { pushes, flat, factory };
}

test("tee + backfill: the Workspace's log opens with the preamble, then follows the run live", async () => {
  const client = new MockFlueClient();
  const { pushes, flat, factory } = fakeEcho();
  const sandbox = new EchoSandbox();
  const host = new RunHost({ store: await mkStore(), sandbox, echo: factory });
  host.register(echoDef(client));

  const feed: RunFeedEvent[] = [];
  const { runId } = await host.start("echoed");
  host.subscribe(runId, (e) => feed.push(e));
  await waitFor(() => pushes.length > 0);

  // The backfilled preamble (ADR-0023): the first push replays the feed-so-far — its markers and
  // Emits, then where the run stands NOW. A status is a level: the walk through placing,
  // provisioning and attaching (all BEFORE the Workspace's Harness existed) is not replayed as
  // three old statuses interleaved with the story, but as the one that is still true.
  const target = sandbox.endpointOf(runId)!;
  assert.equal(pushes[0]!.endpoint, target);
  const preambleStatuses = pushes[0]!.events.filter((e) => e.kind === "status");
  assert.equal(preambleStatuses.length, 1, "the latest status alone");
  assert.equal(pushes[0]!.events.at(-1), preambleStatuses[0], "…as the preamble's last line");
  assert.ok(
    !pushes[0]!.events.some((e) => e.kind === "status" && JSON.stringify(e.value).includes("provisioning")),
    "a superseded status is not replayed",
  );

  // The LOCAL turn runs on this Workspace's own Harness: its transcript prints there, so its
  // markers ride the FEED but never the echo — markers, not mirrors.
  await waitFor(() => admitsOf(client, runId).length === 1);
  await waitFor(() => feed.some((e) => e.kind === "admission" && e.agent === "coder"));
  const localAdmission = feed.find((e) => e.kind === "admission" && e.agent === "coder");
  assert.equal(localAdmission?.kind === "admission" ? localAdmission.endpoint : undefined, target);

  host.sendToAgent(iidOf(client, runId, "coder"), { type: "request_review", summary: "PR up" });

  // The pick moved the run: the Emit (payload included — instance-gated wire) and the status
  // delta tee live; the local turn's admission/pick markers do not.
  await waitFor(() => flat().some((e) => e.kind === "emit"));
  const note = flat().find((e) => e.kind === "emit");
  assert.deepEqual(note?.kind === "emit" ? note.event : undefined, { type: "note", message: "review for solo" });
  // The delta that says where the run now stands lives in the CHILD tree — the wrapper's own
  // value stays "running" while the body moves, which is why the echo status carries children.
  assert.ok(flat().some((e) => e.kind === "status" && JSON.stringify(e.children ?? []).includes("remote")));
  assert.ok(!flat().some((e) => e.kind === "admission" && e.agent === "coder"));
  assert.ok(!flat().some((e) => e.kind === "pick" && e.agent === "coder"));

  // The REMOTE turn (hosted elsewhere) echoes exactly two narrative lines: its admission (agent +
  // framing) and its settlement pick — never a transcript, which the echo cannot even carry.
  await waitFor(() => admitsOf(client, runId).length === 2);
  await waitFor(() => flat().some((e) => e.kind === "admission" && e.agent === "decider"));
  const admission = flat().find((e) => e.kind === "admission" && e.agent === "decider");
  assert.deepEqual(admission, { kind: "admission", agent: "decider", prompt: "approve or not" });

  host.sendToAgent(iidOf(client, runId, "decider"), { type: "done", summary: "ship it" });
  await waitFor(() => flat().some((e) => e.kind === "pick" && e.agent === "decider"));
  const pick = flat().find((e) => e.kind === "pick" && e.agent === "decider");
  assert.deepEqual(pick, { kind: "pick", agent: "decider", event: "done", payload: { summary: "ship it" } });

  // Projection sanity: nothing the wire does not speak leaks through — no endpoints, no context.
  for (const e of flat()) {
    assert.ok(!("endpoint" in e), "the hosting endpoint is tee routing, not narrative");
    assert.ok(!("context" in e) && !("runId" in e), "a status sheds everything but status + value");
  }

  await waitFor(() => host.status(runId) === undefined);
  assert.equal((await host.read(runId))?.status, "done");
});

test("lineage: a Workspace's echo carries its OWNING run's feed only — never a sibling run's", async () => {
  const client = new MockFlueClient();
  const { pushes, factory } = fakeEcho();
  const sandbox = new EchoSandbox();
  const host = new RunHost({ store: await mkStore(), sandbox, echo: factory });
  host.register(echoDef(client));

  const a = await host.start("echoed", { tag: "A" });
  const b = await host.start("echoed", { tag: "B" });
  for (const run of [a, b]) {
    await waitFor(() => admitsOf(client, run.runId).length === 1);
    host.sendToAgent(iidOf(client, run.runId, "coder"), { type: "request_review", summary: "up" });
  }
  await waitFor(() =>
    [a, b].every((run) =>
      pushes.some(
        (p) =>
          p.endpoint === sandbox.endpointOf(run.runId) &&
          p.events.some((e) => e.kind === "emit" && e.event.type === "note"),
      ),
    ),
  );

  for (const [run, tag] of [
    [a, "A"],
    [b, "B"],
  ] as const) {
    const notes = pushes
      .filter((p) => p.endpoint === sandbox.endpointOf(run.runId))
      .flatMap((p) => p.events)
      .filter((e) => e.kind === "emit");
    assert.ok(notes.length > 0);
    for (const e of notes) assert.deepEqual(e.event, { type: "note", message: `review for ${tag}` });
  }
});

test("fire-and-forget: the echo target down costs one log line — the run is untouched", async (t) => {
  const client = new MockFlueClient();
  const { factory } = fakeEcho({ down: true });
  const host = new RunHost({ store: await mkStore(), sandbox: new EchoSandbox(), echo: factory });
  host.register(echoDef(client));
  const logged = t.mock.method(console, "error", () => {});

  const { runId } = await host.start("echoed");
  await waitFor(() => admitsOf(client, runId).length === 1);
  host.sendToAgent(iidOf(client, runId, "coder"), { type: "request_review", summary: "up" });
  await waitFor(() => admitsOf(client, runId).length === 2);
  host.sendToAgent(iidOf(client, runId, "decider"), { type: "done" });

  // The run settles `done` — no fault, no stall — while every push was refused.
  await waitFor(() => host.status(runId) === undefined);
  const final = await host.read(runId);
  assert.equal(final?.status, "done");
  assert.equal(final?.fault, undefined);
  // Log-and-continue, at most: ONE line for the whole attachment, not one per event.
  await waitFor(() => logged.mock.callCount() > 0);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(
    String(logged.mock.calls[0]?.arguments[0]),
    /^jr2\.orchestrator action=echo-failed run=\S+ url=http:\/\/ws-\S+ error=.+ msg="log only: the run is unaffected"$/,
  );
});

test("a host with no echo factory runs identically — the echo is a courtesy, never a dependency", async () => {
  const client = new MockFlueClient();
  const host = new RunHost({ store: await mkStore(), sandbox: new EchoSandbox() }); // no `echo`
  host.register(echoDef(client));
  const { runId } = await host.start("echoed");
  await waitFor(() => admitsOf(client, runId).length === 1);
  host.sendToAgent(iidOf(client, runId, "coder"), { type: "request_review", summary: "up" });
  await waitFor(() => admitsOf(client, runId).length === 2);
  host.sendToAgent(iidOf(client, runId, "decider"), { type: "done" });
  await waitFor(() => host.status(runId) === undefined);
  assert.equal((await host.read(runId))?.status, "done");
});

test("the echo goes on its Workspace's mutual TLS when the host has a pinned config for it — that pod's key, never the Instance token (ADR-0058)", async () => {
  const client = new MockFlueClient();
  const given: Array<{ pinned: unknown }> = [];
  const factory = (_endpoint: string, pinned?: unknown) => {
    given.push({ pinned });
    return async () => {};
  };
  const sandbox = new EchoSandbox();
  const pinnedFor = (placement: string) => ({ own: placementKey(Buffer.alloc(32, 1), placement), harnessKey: "" });
  const host = new RunHost({
    store: await mkStore(),
    sandbox,
    echo: factory,
    harnessPinned: pinnedFor,
  });
  host.register(echoDef(client));
  const { runId } = await host.start("echoed");
  await waitFor(() => given.length > 0);
  const name = new URL(sandbox.endpointOf(runId)!).hostname.replace(/\.test$/, "");
  assert.ok(given.length > 0);
  for (const g of given) {
    assert.equal(
      (g.pinned as { own?: { publicKey?: string } } | undefined)?.own?.publicKey,
      placementKey(Buffer.alloc(32, 1), name).publicKey,
      "the echo factory is given the placement's pinned config",
    );
  }
  await host.stop(runId);
});

// ---- A status is a level, so the echo coalesces it (ADR-0023) ----------------------------------

const status = (value: string): EchoEvent => ({ kind: "status", status: "active", value });
const note = (message: string): EchoEvent => ({ kind: "emit", event: { type: "note", message } });
const admission = (agent: string): EchoEvent => ({ kind: "admission", agent, prompt: "go" });
const pick = (agent: string): EchoEvent => ({ kind: "pick", agent, event: "done" });

/** A Harness that answers only when told to: each push parks until `answer()`. */
function slowEcho() {
  const pushes: EchoEvent[][] = [];
  const waiting: Array<() => void> = [];
  const push = (events: EchoEvent[]) => {
    pushes.push(events);
    return new Promise<void>((resolve) => waiting.push(resolve));
  };
  const answer = () => waiting.shift()?.();
  return { pushes, push, answer };
}

test("a slow Harness gets one status carrying the latest value, and every marker in order", async () => {
  const echo = slowEcho();
  const enqueue = echoOutbox(echo.push, () => assert.fail("nothing failed"));

  enqueue([status("s1")]);
  await waitFor(() => echo.pushes.length === 1); // in flight, unanswered

  // The feed moves on while the Harness sits on that push.
  for (const ev of [note("a"), status("s2"), admission("decider"), status("s3"), pick("decider")]) enqueue([ev]);
  echo.answer();
  await waitFor(() => echo.pushes.length === 2);

  // s2 is superseded and gone. The ordering rule: the one status sits where the NEWEST status
  // arrived — after the Emit and the admission fed before s3, before the pick fed after it.
  assert.deepEqual(echo.pushes[1], [note("a"), admission("decider"), status("s3"), pick("decider")]);
  echo.answer();
});

test("a burst leaves as one push, and a failed push does not stop the next", async () => {
  const pushes: EchoEvent[][] = [];
  const failures: unknown[] = [];
  let refuse = true;
  const enqueue = echoOutbox(
    async (events) => {
      pushes.push(events);
      if (refuse) throw new Error("ECONNREFUSED");
    },
    (err) => failures.push(err),
  );

  // One synchronous burst — a transition's Emit and statuses — costs one push, not three.
  enqueue([status("s1"), note("a")]);
  enqueue([status("s2")]);
  await waitFor(() => failures.length === 1);
  assert.deepEqual(pushes, [[note("a"), status("s2")]]);

  // Fire-and-forget: the refusal went to `report`, and the outbox still drains.
  refuse = false;
  enqueue([pick("decider")]);
  await waitFor(() => pushes.length === 2);
  assert.deepEqual(pushes[1], [pick("decider")]);
  assert.equal(failures.length, 1);
});

test("a status the same as the one the log shows is not pushed again", async () => {
  const pushes: EchoEvent[][] = [];
  const enqueue = echoOutbox(
    async (events) => void pushes.push(events),
    () => assert.fail("nothing failed"),
  );
  enqueue([status("s1")]);
  await waitFor(() => pushes.length === 1);
  // An Agent actor's own transition: a new status frame at the same level.
  enqueue([status("s1")]);
  // A move away and back before the push leaves: the log still shows s1, so nothing is pushed.
  enqueue([note("a"), status("s2"), status("s1")]);
  enqueue([status("s3")]);
  await waitFor(() => pushes.length === 2);
  assert.deepEqual(pushes, [[status("s1")], [note("a"), status("s3")]]);
});

test("the replay is the story so far, then where the run stands now — not the old statuses", async () => {
  const client = new MockFlueClient();
  const { pushes, factory } = fakeEcho();
  const host = new RunHost({ store: await mkStore(), sandbox: new EchoSandbox(), echo: factory });
  // Two Emits before the Workspace exists, and a walk of statuses around and after them.
  const feature = echoDef(client).machine;
  const root = jr2Setup({
    types: {} as { emitted: { type: "note"; message: string } },
    events: [],
    actors: { feature },
  }).createMachine({
    id: "root",
    initial: "opening",
    states: {
      opening: {
        entry: [emit({ type: "note", message: "first" }), emit({ type: "note", message: "second" })],
        after: { 5: "working" },
      },
      working: { invoke: { src: "feature" } },
    },
  });
  host.register({ name: "storied", machine: root, provide: () => ({}) });

  const { runId } = await host.start("storied");
  await waitFor(() => pushes.length > 0);

  const { events } = pushes[0]!;
  assert.deepEqual(
    events.flatMap((e) => (e.kind === "emit" ? [e.event.message] : [])),
    ["first", "second"],
    "the Emits, in feed order",
  );
  assert.equal(events.filter((e) => e.kind === "status").length, 1, "one status: the latest");
  assert.equal(events.at(-1)?.kind, "status", "…after the story, not interleaved with it");
  await host.stop(runId);
});

test("the lines of the run's Effects are not in the replay: an Emit before 1000 of them is there", async () => {
  const { pushes, factory } = fakeEcho();
  const host = new RunHost({ store: await mkStore(), sandbox: new EchoSandbox(), echo: factory });
  const calls = fromPromise(async ({ system }) => {
    for (let n = 0; n < 1000; n++) {
      boundRun(system)!.marker!({ kind: "effect", slot: "page", effect: `e-${n}`, stage: "settled" });
    }
  });
  const root = jr2Setup({
    types: {} as { emitted: { type: "note"; message: string } },
    events: [],
    actors: { feature: echoDef(new MockFlueClient()).machine, calls },
  }).createMachine({
    id: "root",
    initial: "opening",
    states: {
      opening: { entry: emit({ type: "note", message: "first" }), after: { 5: "calling" } },
      calling: { invoke: { src: "calls", onDone: "working" } },
      working: { invoke: { src: "feature" } },
    },
  });
  host.register({ name: "calls", machine: root, provide: () => ({}) });
  await host.start("calls");
  await waitFor(() => pushes.length > 0);
  assert.deepEqual(
    pushes[0]!.events.flatMap((e) => (e.kind === "emit" ? [e.event.message] : [])),
    ["first"],
  );
});
