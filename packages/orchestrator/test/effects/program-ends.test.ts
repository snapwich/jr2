// The end of the programs of an Effect whose state exited, when the Orchestrator ended before they did (ADR-0067, ADR-0090):
// the real RunHost and its store, on a fake Harness and a fake Effector. script-in-sandbox.test.ts and
// script-in-command-pod.test.ts have the same for a Script, on the real ones.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { commandWith } from "../../src/effects/command-effect.ts";
import { programsGoneWith, type EffectLogic, type EffectRow, type ProgramsLeft } from "../../src/effects/effect.ts";
import { createEffectorClient } from "../../src/effects/effector-wire.ts";
import { secret } from "../../src/effects/http-parts.ts";
import { endProgramsLeft, PROGRAM_END_TIMING, type ProgramPorts } from "../../src/effects/program-ends.ts";
import type { ScriptsPort } from "../../src/effects/scripts-client.ts";
import { worktreeWith } from "../../src/effects/worktree.ts";
import { RunHost, type RunHostOptions } from "../../src/runs/run-host.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import type { ExecPortFactory } from "../../src/turns/exec-port.ts";
import { FakeCommandPods } from "../_commands.ts";
import { FakeEffector } from "../_effector.ts";
import { FakeHarnessExec, fakeWorkspace, handles, readyCuts } from "../_effects.ts";
import { mkStore, waitFor } from "../_fixtures.ts";

const leave = defineEvent({ name: "leave", input: z.object({}) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEffect = EffectLogic<any, unknown>;

const WORKTREE = "/work/app/run";
const none = () => assert.fail("not of this test");
const portsOf = (ports: Partial<ProgramPorts>): ProgramPorts => ({
  exec: none,
  effector: none,
  scripts: none,
  ...ports,
});

/** The Harness, and the way to it from an Orchestrator whose words do not arrive any more. */
function harness() {
  const fake = new FakeHarnessExec();
  const deaf: ExecPortFactory = (endpoint) => {
    const away = async () => {
      throw new Error("socket hang up");
    };
    return { ...fake.port(endpoint), kill: away, endCalls: away };
  };
  return { fake, deaf };
}

const machineOf = (effect: AnyEffect, input: object) =>
  jr2Setup({
    events: [leave],
    actors: {
      ws: fakeWorkspace({ ...handles({ app: "/work/app" }), bindings: { app: "https://git.example.com/o/app.git" } }),
      cut: worktreeWith(readyCuts),
      effect,
    },
  }).createMachine({
    id: "wf",
    invoke: { src: "ws" },
    initial: "cutting",
    states: {
      cutting: { invoke: { src: "cut", input: { path: WORKTREE, branch: "b" }, onDone: "running" } },
      running: {
        invoke: [
          { src: "effect", input: () => input as never, onDone: "done" },
          { src: "gate", id: "exit" },
        ],
        on: { leave: "left" },
      },
      left: {},
      done: {},
    },
  });

/** Start the Effect, let its state exit while it runs, and end the Orchestrator. Then start the next ones on the store. */
async function crashed(o: {
  effect: AnyEffect;
  input: object;
  runs: () => boolean;
  options?: Partial<RunHostOptions>;
}) {
  const store = await mkStore();
  const boot = (options: Partial<RunHostOptions> = {}) => {
    const host = new RunHost({ store, ...options });
    host.register({ name: "fx", machine: machineOf(o.effect, o.input), provide: () => ({}) });
    return host;
  };
  const first = boot(o.options);
  const { runId } = await first.start("fx");
  await waitFor(o.runs);
  first.sendToGate(runId, "exit", { type: "leave" });
  await waitFor(() => first.status(runId)?.value === "left");
  await first.stop(runId);
  const row = async () =>
    Object.values(((await store.load(runId))!.snapshot as { effects: Record<string, EffectRow> }).effects).find(
      (r) => r.slot === "effect",
    )!;
  /** A next Orchestrator, once the row says that the end is done, and it stopped too. */
  const next = async (options: Partial<RunHostOptions>) => {
    const host = boot(options);
    await host.restore();
    for (const until = Date.now() + 5000; "left" in (await row()); ) {
      assert.ok(Date.now() < until, "the row says that the end is done");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(host.status(runId)?.value, "left");
    await host.stop(runId);
  };
  return { row, next };
}

test("a command and a cut in the Sandbox: the next Orchestrator ends each one time at its Harness", async () => {
  const kinds: Array<[object, (port: ExecPortFactory) => AnyEffect, boolean]> = [
    [{ worktree: WORKTREE }, (port) => commandWith(port, ["sleep", "300"]) as AnyEffect, false],
    [{ path: "/work/app/other", branch: "c" }, (port) => worktreeWith(port) as unknown as AnyEffect, true],
  ];
  for (const [input, effect, cut] of kinds) {
    const { fake, deaf } = harness();
    const rig = await crashed({ effect: effect(deaf), input, runs: () => fake.starts.length === 1 });
    const id = fake.starts[0]!.id;
    const left = { in: "sandbox", endpoint: handles().endpoint, placement: "ws-1", exec: id, ...(cut ? { cut } : {}) };
    assert.deepEqual((await rig.row()) as { left?: ProgramsLeft }, { ...(await rig.row()), left });
    assert.deepEqual(fake.kills, []);
    const programPorts = portsOf({ exec: fake.factory });
    await rig.next({ programPorts });
    await rig.next({ programPorts });
    assert.deepEqual(fake.kills, [id]);
  }
});

test("a command in a Command pod: the next Orchestrator stops it at the Effector, and its Command object goes", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const pods = new FakeCommandPods();
  const effector = () => ({ placement: "sandbox" as const, service: "ws-1:8082" });
  const client = createEffectorClient({ transport: fake.transport });
  const deaf = () => ({
    ...client,
    start: client.start.bind(client),
    find: client.find.bind(client),
    poll: client.poll.bind(client),
    stop: () => new Promise<never>(() => {}),
  });
  const effect = commandWith(none, ["sleep", "300"], { secrets: { TOKEN: secret("t") } }, deaf as never) as AnyEffect;
  const rig = await crashed({
    effect,
    input: { worktree: WORKTREE },
    runs: () => fake.calls.some((c) => c.method === "GET"),
    options: { effector, commandPods: pods },
  });
  const row = await rig.row();
  assert.ok(row.state === "aborted");
  assert.deepEqual(row.left, { in: "command-pod", sandbox: "ws-1" });
  assert.equal(pods.live().length, 1);
  await rig.next({ effector, commandPods: pods, programPorts: portsOf({ effector: () => client }) });
  assert.deepEqual(fake.stopped, [fake.starts[0]!.id]);
  assert.deepEqual(pods.live(), []);
});

test("a restore gives each row one try with a bound: after it the row says no more where its programs are", async (t: TestContext) => {
  const { ...before } = PROGRAM_END_TIMING;
  t.after(() => Object.assign(PROGRAM_END_TIMING, before));
  Object.assign(PROGRAM_END_TIMING, { withinMs: 50, againMs: 5 });
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const rowOf = (left: ProgramsLeft): EffectRow => ({ state: "aborted", kind: "script", slot: "s", left, at: "" });
  const rows: Record<string, EffectRow> = {
    a: rowOf({ in: "sandbox", endpoint: "http://gone", placement: "ws-1", exec: "a" }),
    b: rowOf({ in: "command-pod", sandbox: "ws-1", script: "b.2" }),
  };
  const binding = (more: object = {}) =>
    ({
      runId: "r",
      effectRow: (id: string) => rows[id],
      recordEffect: (id: string, row: EffectRow) => void (rows[id] = row),
      effector: () => ({ placement: "sandbox", service: "here" }),
      ...more,
    }) as unknown as Parameters<typeof endProgramsLeft>[0];
  const left = () => Object.entries(rows).map(([id, row]) => [id, (row as { left: ProgramsLeft }).left] as const);
  const away = async () => {
    throw new Error("away");
  };
  const ended: string[] = [];
  const ports = portsOf({
    exec: () => ({ endCalls: away }) as never,
    scripts: () => ({ end: async (id: string) => void ended.push(id) }) as unknown as ScriptsPort,
  });
  // A host that parks the run did not end them, so the next one tries again.
  await endProgramsLeft(binding({ hostStopping: true }), left(), ports);
  assert.ok(Object.values(rows).every((row) => "left" in row));
  await endProgramsLeft(binding(), left(), ports);
  assert.ok(Object.values(rows).every((row) => !("left" in row)));
  assert.deepEqual(ended, ["b.2", "b.2"]);
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /program-end-failed.*did not take the end/);
});

test("a restore whose try fails says nothing when the Sandbox of the programs was deleted meanwhile", async (t: TestContext) => {
  const { ...before } = PROGRAM_END_TIMING;
  t.after(() => Object.assign(PROGRAM_END_TIMING, before));
  Object.assign(PROGRAM_END_TIMING, { withinMs: 50 });
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const left: ProgramsLeft = { in: "sandbox", endpoint: "http://gone", placement: "ws-1", exec: "a" };
  const rows: Record<string, EffectRow> = { a: { state: "aborted", kind: "command", slot: "s", left, at: "" } };
  const binding = {
    runId: "r",
    effectRow: (id: string) => rows[id],
    effectRows: () => rows,
    recordEffect: (id: string, row: EffectRow) => void (rows[id] = row),
  } as unknown as Parameters<typeof endProgramsLeft>[0];
  const kill = async () => {
    programsGoneWith(binding, "ws-1");
    throw new Error("away");
  };
  await endProgramsLeft(binding, [["a", left]], portsOf({ exec: () => ({ kill, endCalls: kill }) as never }));
  assert.ok(!("left" in rows["a"]!));
  assert.deepEqual(lines, []);
});
