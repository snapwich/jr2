// A stopped state stops its credentialed command (ADR-0067, ADR-0068): when the actor of a
// credentialed command stops before its process ends — the invoking state exits, or the run is
// cancelled — the Orchestrator sends one signed DELETE on that Effect's own path to its Sandbox
// Effector, through the injected transport (ADR-0010). A settled Effect sends none, a parked run
// sends none (it re-attaches on restore), and a push or a file-body http has no stop.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import type { EffectLogic } from "../../src/effects/effect.ts";
import type { ExecPortFactory } from "../../src/turns/exec-port.ts";
import { commandWith } from "../../src/effects/command-effect.ts";
import { createEffectorClient } from "../../src/effects/effector-wire.ts";
import { bearer, file, secret } from "../../src/effects/http-parts.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import { httpFileWith, pushWith } from "../../src/effects/sandbox-effect.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { worktreeWith } from "../../src/effects/worktree.ts";
import { FakeCommandPods } from "../_commands.ts";
import { FakeEffector } from "../_effector.ts";
import { fakeWorkspace, handles, FakeHarnessExec } from "../_effects.ts";
import { mkStore, waitFor } from "../_fixtures.ts";

const go = defineEvent({ name: "go", input: z.object({}) });
const leave = defineEvent({ name: "leave", input: z.object({}) });
const finish = defineEvent({ name: "finish", input: z.object({}) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEffect = EffectLogic<any, unknown>;

const ws = () => ({
  ...handles({ app: "/work/app" }),
  bindings: { app: "https://git.example.com/ourorg/app.git" },
});

const WORKTREE = "/work/app/run";

/** A Harness whose one program is the cut, which is `ready` at once: each Effect here names a Worktree,
 * and a credentialed command, a push and a file body each need the cut's row (ADR-0075). */
function readyCut(): ExecPortFactory {
  const harness = new FakeHarnessExec();
  const row = { outcome: "ready", slot: "app", path: WORKTREE, branch: "b", head: "a".repeat(40), found: "none" };
  return (endpoint) => {
    const port = harness.port(endpoint);
    return {
      ...port,
      start: async (id, req, signal) => {
        await port.start(id, req, signal);
        harness.settle({ outcome: "exited", code: 0, tail: JSON.stringify(row) }, id);
      },
    };
  };
}

/** A Machine that cuts a Worktree, then invokes the Effect in `running` beside a Gate `exit`; `leave`
 * exits it, and `finish` exits it into the run's final state. */
function machineOf(effect: AnyEffect) {
  const actors = { ws: fakeWorkspace(ws()), cut: worktreeWith(readyCut()), effect };
  return jr2Setup({ events: [go, leave, finish], actors }).createMachine({
    id: "wf",
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { go: "cutting" } },
      cutting: {
        invoke: { src: "cut", input: { path: WORKTREE, branch: "b" }, onDone: "running", onError: "faulted" },
      },
      running: {
        invoke: [
          {
            src: "effect",
            input: () => ({ worktree: WORKTREE, path: "dist/report.pdf" }) as never,
            onDone: "done",
            onError: "faulted",
          },
          { src: "gate", id: "exit" },
        ],
        on: { leave: "left", finish: "finished" },
      },
      left: {},
      finished: { type: "final" },
      done: {},
      faulted: {},
    },
  });
}

/** The Command pods of every rig here: a credentialed command writes its Command object there. */
const pods = new FakeCommandPods();
const target = {
  effector: () => ({ placement: "sandbox" as const, service: "ws-1:8082" }),
  commandPods: pods,
};
const port = (fake: FakeEffector) => () => createEffectorClient({ transport: fake.transport });

const credentialed = (fake: FakeEffector) =>
  commandWith(
    new FakeHarnessExec().factory,
    ["sleep", "300"],
    { secrets: { TOKEN: secret("deploy-token") } },
    port(fake),
  ) as AnyEffect;

async function running(effect: AnyEffect, fake: FakeEffector) {
  const host = new RunHost({ store: await mkStore(), ...target });
  host.register({ name: "fx", machine: machineOf(effect), provide: () => ({}) });
  const { runId } = await host.start("fx");
  const feed: string[] = [];
  host.subscribe(runId, (ev) => {
    if (ev.kind === "effect" && ev.stage === "aborted") feed.push(ev.text ?? "");
  });
  host.sendToGate(runId, "start", { type: "go" });
  await waitFor(() => fake.starts.length === 1);
  // The start was answered, so the Effect is followed: what a stop must reach.
  await waitFor(() => fake.calls.some((c) => c.method === "GET"));
  return { host, runId, feed };
}

const deletes = (fake: FakeEffector) => fake.calls.filter((c) => c.method === "DELETE");
const settleTicks = () => new Promise((r) => setTimeout(r, 100));

test("a credentialed command whose state exits is stopped: one signed DELETE on the Effect's own path", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const { host, runId } = await running(credentialed(fake), fake);
  host.sendToGate(runId, "exit", { type: "leave" });
  await waitFor(() => deletes(fake).length === 1);
  await settleTicks();
  const [del] = deletes(fake);
  assert.equal(deletes(fake).length, 1, "sent once");
  assert.equal(del!.path, `/effects/${encodeURIComponent(fake.starts[0]!.id)}`);
  // The fake verified its signature as the Effector does, and stopped it there.
  assert.deepEqual(fake.stopped, [fake.starts[0]!.id]);
  assert.equal(host.status(runId)?.value, "left");
});

test("a cancelled run stops its credentialed command; a parked run does not", async () => {
  const cancelled = new FakeEffector(["sandbox"]);
  const one = await running(credentialed(cancelled), cancelled);
  await one.host.cancel(one.runId);
  await waitFor(() => deletes(cancelled).length === 1);
  await settleTicks();
  assert.equal(deletes(cancelled).length, 1);

  const parked = new FakeEffector(["sandbox"]);
  const two = await running(credentialed(parked), parked);
  await two.host.stop(two.runId);
  await settleTicks();
  assert.equal(deletes(parked).length, 0, "a park is not an exit: the command re-attaches on restore");
});

test("a settled credentialed command sends no DELETE when its state exits", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const { host, runId } = await running(credentialed(fake), fake);
  fake.settle({ outcome: "exited", ok: true, code: 0, stdout: "done\n", stderr: "" });
  await waitFor(() => host.status(runId)?.value === "done");
  await settleTicks();
  assert.equal(deletes(fake).length, 0);
});

test("a push and a file-body http have no stop: their state's exit sends no DELETE", async () => {
  const input = z.object({ path: z.string() });
  const kinds: Record<string, (fake: FakeEffector) => AnyEffect> = {
    push: (fake) => pushWith(port(fake), {}) as AnyEffect,
    http: (fake) =>
      httpFileWith(port(fake), {
        method: "PUT",
        url: "https://files.example.com/reports",
        auth: bearer(secret("files")),
        input,
        body: file<typeof input>(({ path }) => path),
      }) as AnyEffect,
  };
  for (const [name, effect] of Object.entries(kinds)) {
    const fake = new FakeEffector(["sandbox"]);
    const { host, runId } = await running(effect(fake), fake);
    host.sendToGate(runId, "exit", { type: "leave" });
    await waitFor(() => host.status(runId)?.value === "left");
    await settleTicks();
    assert.equal(deletes(fake).length, 0, `${name} sent a DELETE`);
  }
});

test("the stop's answer is said on the feed: the command was stopped, `exited` with the signal", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const { host, runId, feed } = await running(credentialed(fake), fake);
  host.sendToGate(runId, "exit", { type: "leave" });
  await waitFor(() => feed.length === 2);
  assert.match(feed[0]!, /was asked to stop it; outcome unknown/);
  assert.equal(feed[1], "its Effector stopped it: exited with SIGTERM");
});

test("a stop that came before the program started is said on the feed as the Effector settled it: it did not run", async () => {
  const fake = new FakeEffector(["sandbox"]);
  fake.stopOutcome = { outcome: "unknown", reason: "its state exited before the command started; it did not run" };
  const { host, runId, feed } = await running(credentialed(fake), fake);
  host.sendToGate(runId, "exit", { type: "leave" });
  await waitFor(() => feed.length === 2);
  assert.equal(feed[1], "its Effector stopped it: its state exited before the command started; it did not run");
});

test("a stop that no replica holds the Effect for is said on the feed: a start still on the way runs nothing", async () => {
  const fake = new FakeEffector(["sandbox"]);
  fake.stopsMissing = true;
  const { host, runId, feed } = await running(credentialed(fake), fake);
  host.sendToGate(runId, "exit", { type: "leave" });
  await waitFor(() => feed.length === 2);
  assert.equal(
    feed[1],
    "its Effector held no such Effect when asked to stop it; a start still on the way runs nothing",
  );
});

test("a state that exits while its credentialed command's start is on the wire sends one DELETE, and the start then runs nothing", async () => {
  const fake = new FakeEffector(["sandbox"]);
  let arrive!: () => void;
  fake.startsHeld = new Promise<void>((resolve) => (arrive = resolve));
  const host = new RunHost({ store: await mkStore(), ...target });
  host.register({ name: "fx", machine: machineOf(credentialed(fake)), provide: () => ({}) });
  const { runId } = await host.start("fx");
  const feed: string[] = [];
  host.subscribe(runId, (ev) => {
    if (ev.kind === "effect" && ev.stage === "aborted") feed.push(ev.text ?? "");
  });
  host.sendToGate(runId, "start", { type: "go" });
  await waitFor(() => fake.calls.some((c) => c.method === "POST"));
  host.sendToGate(runId, "exit", { type: "leave" });
  await waitFor(() => deletes(fake).length === 1 && feed.length === 2);
  assert.equal(
    feed[1],
    "its Effector held no such Effect when asked to stop it; a start still on the way runs nothing",
  );
  // The start arrives after its stop.
  arrive();
  await settleTicks();
  assert.equal(fake.starts.length, 0, "the start that arrived after its stop ran nothing");
  assert.equal(deletes(fake).length, 1, "sent once");
  assert.equal(host.status(runId)?.value, "left");
});

test("a stop that does not reach its Workspace's Effector is said on the feed while the run goes on", async () => {
  const fake = new FakeEffector(["sandbox"]);
  fake.stopsFail = true;
  const { host, runId, feed } = await running(credentialed(fake), fake);
  host.sendToGate(runId, "exit", { type: "leave" });
  await waitFor(() => feed.length === 2);
  assert.match(
    feed[1]!,
    /^the stop did not reach its Effector \(connect ECONNREFUSED .*\); it may run until its timeout$/,
  );
});

test("a stop that does not reach its Workspace's Effector after its run ended is said in the Orchestrator's log", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => logged.push(String(line)));
  const ends: Record<string, (host: RunHost, runId: string) => Promise<unknown>> = {
    cancel: (host, runId) => host.cancel(runId),
    "final state": async (host, runId) => host.sendToGate(runId, "exit", { type: "finish" }),
  };
  for (const [name, end] of Object.entries(ends)) {
    logged.length = 0;
    const fake = new FakeEffector(["sandbox"]);
    fake.stopsFail = true;
    const { host, runId } = await running(credentialed(fake), fake);
    await end(host, runId);
    await waitFor(() => logged.some((l) => l.includes("did not reach")));
    const line = logged.find((l) => l.includes("did not reach"))!;
    assert.match(
      line,
      new RegExp(
        `^jr2\\.orchestrator action=effect run=${runId} slot=effect effect=\\S+ stage=aborted msg="the stop did not reach its Effector`,
      ),
      name,
    );
    assert.equal(deletes(fake).length, 1, name);
  }
});
