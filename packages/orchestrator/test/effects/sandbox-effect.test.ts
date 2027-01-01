// The Workspace's Effector's kinds from the Orchestrator's side (ADR-0067): push, a file-body http and the
// credentialed command, driven through the real client against the in-process fake
// Effector (ADR-0010) — the start each builds from the Workspace's handles, the commit the intent
// row keeps, and the restore rule per kind.

import { test } from "node:test";
import { placementKey } from "../../src/cluster/placement-key.ts";
import assert from "node:assert/strict";
import { assign } from "xstate";
import { z } from "zod";
import { defineEvent } from "../../src/turns/define-event.ts";
import {
  inputKeysOf,
  isEffect,
  arg,
  fileAt,
  placementOf,
  type EffectLogic,
  type EffectRow,
  type HttpParts,
} from "../../src/effects/effect.ts";
import type { ExecPortFactory } from "../../src/turns/exec-port.ts";
import { commandWith } from "../../src/effects/command-effect.ts";
import {
  createEffectorClient,
  MAX_START_BYTES,
  PushOutputShape,
  PushStartShape,
  type CommandPodStart,
  type PushStartRequest,
} from "../../src/effects/effector-wire.ts";
import { http } from "../../src/effects/http-effect.ts";
import { bearer, file, secret } from "../../src/effects/http-parts.ts";
import { partsOf } from "../../src/authoring/parts.ts";
import { RunHost } from "../../src/runs/run-host.ts";
import { httpFileWith, pushParts, pushWith } from "../../src/effects/sandbox-effect.ts";
import { createSyncPort, type SyncPortFactory } from "../../src/effects/sync-client.ts";
import type { SyncAnswer, SyncRequest } from "@jr2/agent-protocol/wire";
import { effectorTarget } from "../../src/server/instance.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import { worktreeWith } from "../../src/effects/worktree.ts";
import { FakeCommandPods } from "../_commands.ts";
import { FakeEffector } from "../_effector.ts";
import { fakeWorkspace, handles, FakeHarnessExec, readyCuts } from "../_effects.ts";
import { mkStore, waitFor } from "../_fixtures.ts";

const go = defineEvent({ name: "go", input: z.object({}) });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEffect = EffectLogic<any, unknown>;

/** Wait for an async condition (a ledger read), polling. The bound is generous, because a loaded
 * computer can be slow; a condition that holds returns at once. */
async function until(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("the condition never held");
    await new Promise((r) => setTimeout(r, 10));
  }
}
type Ctx = { result?: unknown; fault?: string };

const ws = () => ({
  ...handles(),
  bindings: { app: "https://github.com/ourorg/app.git" },
});

/** A Workspace with no Repo Slot (ADR-0051): no path, no Binding, no Worktree to cut. */
const slotless = () => handles({});

/** The one Worktree of these tests, and the branch of its cut. */
const WT = "/work/app/jr2-run-1";
const BRANCH = "jr2/run-1";

const cut = () => worktreeWith(readyCuts);

/** Cut the Worktree when the Workspace has a Repo Slot, then run `effect` in it. */
function machineOf(effect: AnyEffect, input: object = { path: "dist/report.pdf" }, h = ws()) {
  const slots = Object.keys(h.repos).length > 0;
  return jr2Setup({
    types: {} as { context: Ctx },
    events: [go],
    actors: { ws: fakeWorkspace(h), effect, cut: cut() },
  }).createMachine({
    id: "wf",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { go: slots ? "cutting" : "running" } },
      cutting: { invoke: { src: "cut", input: { path: WT, branch: BRANCH }, onDone: "running" } },
      running: {
        invoke: {
          src: "effect",
          input: () => ({ ...(slots ? { worktree: WT } : {}), ...input }) as never,
          onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
          onError: { target: "faulted", actions: assign({ fault: ({ event }) => (event.error as Error).message }) },
        },
      },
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

async function started(effect: AnyEffect, store?: SnapshotStore, input?: object, h?: ReturnType<typeof ws>) {
  const s = store ?? (await mkStore());
  const host = new RunHost({ store: s, ...target });
  host.register({ name: "fx", machine: machineOf(effect, input, h), provide: () => ({}) });
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go" });
  return { host, store: s, runId };
}

async function restored(store: SnapshotStore, effect: AnyEffect): Promise<RunHost> {
  const host = new RunHost({ store, ...target });
  host.register({ name: "fx", machine: machineOf(effect), provide: () => ({}) });
  await host.restore();
  return host;
}

const ledger = async (store: SnapshotStore, runId: string): Promise<Record<string, EffectRow>> =>
  ((await store.load(runId))?.snapshot as { effects?: Record<string, EffectRow> }).effects ?? {};

const pushed = (published: string) => ({
  outcome: "pushed",
  published,
  source: "a".repeat(40),
  via: "ancestry",
  newCommits: 1,
  bundle: "QlVORExF",
});

/** The Workspace's Harness sync, in-process: what each call asked, and the answer it gives. */
class FakeSync {
  readonly calls: Array<{ endpoint: string; req: SyncRequest }> = [];
  answer: SyncAnswer = { sync: "synced", from: "a".repeat(40), to: "b".repeat(40), replayed: 0, tries: 1 };
  factory: SyncPortFactory = (endpoint) => ({
    sync: async (req) => {
      this.calls.push({ endpoint, req });
      return this.answer;
    },
  });
}

test("a push's sync goes on its Workspace Harness's mutual TLS when the host has a pinned config for the placement (ADR-0058)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const given: unknown[] = [];
  const syncs = new FakeSync();
  const factory: SyncPortFactory = (endpoint, pinned) => {
    given.push(pinned);
    return syncs.factory(endpoint);
  };
  const pinned = { own: placementKey(Buffer.alloc(32, 1), "ws-1"), harnessKey: "" };
  const host = new RunHost({
    store: await mkStore(),
    ...target,
    harnessPinned: (placement) => {
      if (placement !== "ws-1") throw new Error(`no placement ${placement}`);
      return pinned;
    },
  });
  host.register({
    name: "fx",
    machine: machineOf(pushWith(port(fake), { sign: true }, factory) as AnyEffect),
    provide: () => ({}),
  });
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go" });
  await waitFor(() => fake.starts.length === 1);
  fake.settle(pushed("b".repeat(40)));
  await waitFor(() => host.status(runId)?.value === "done");
  assert.equal(syncs.calls.length, 1);
  assert.deepEqual(given, [pinned], "the sync port is given the placement's pinned config");
  await host.stop(runId);
});

test("a push: the start names the Workspace's repositories and Binding; the pinned commit goes to the intent row; the bundle never reaches the Machine", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const syncs = new FakeSync();
  const rig = await started(pushWith(port(fake), { sign: true }, syncs.factory) as AnyEffect);
  await waitFor(() => fake.starts.length === 1);
  const req = fake.starts[0]!.req as PushStartRequest;
  assert.equal(req.kind, "push");
  assert.deepEqual(req.push.repo, {
    gitDir: "app/default/.git",
    worktree: "app/jr2-run-1",
  });
  assert.equal(req.push.url, "https://github.com/ourorg/app.git");
  assert.equal(req.push.branch, "jr2/run-1");
  assert.equal(req.push.sign, true);
  assert.equal(req.push.pin, undefined, "the Effector reads the tip");
  assert.equal(req.push.base, undefined, "a Binding that names no base sends none");
  await until(async () => Object.values(await ledger(rig.store, rig.runId)).some((r) => "pinned" in r));
  const row = Object.values(await ledger(rig.store, rig.runId)).find((r) => r.kind === "push") as Extract<
    EffectRow,
    { placement: "sandbox" }
  >;
  assert.equal(row.pinned, fake.tip);
  assert.equal(row.sandbox, "ws-1");
  fake.settle(pushed("b".repeat(40)));
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
  const result = (rig.host.status(rig.runId)?.context as Ctx).result as Record<string, unknown>;
  assert.equal(result.outcome, "pushed");
  assert.equal(result.published, "b".repeat(40));
  assert.equal("bundle" in result, false);
  // The sync ran in the Workspace's Harness, from the bundle the Effector wrote, and its answer is
  // a field beside the outcome.
  assert.equal(syncs.calls.length, 1);
  assert.deepEqual(syncs.calls[0]!.req, {
    worktree: "/work/app/jr2-run-1",
    branch: "jr2/run-1",
    published: "b".repeat(40),
    source: "a".repeat(40),
    bundle: "QlVORExF",
  });
  assert.equal(result.sync, "synced");
  assert.equal("syncReason" in result, false);
});

test("a push: the intent row that names the pinned commit keeps the time of the first intent, so the Effect's time runs from its start (ADR-0087)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  let release!: () => void;
  fake.startsHeld = new Promise<void>((r) => (release = r));
  const rig = await started(pushWith(port(fake), {}, new FakeSync().factory) as AnyEffect);
  const pushRow = async () => Object.values(await ledger(rig.store, rig.runId)).find((r) => r.kind === "push");
  await until(async () => (await pushRow())?.state === "intent");
  const first = (await pushRow())!;
  assert.equal("pinned" in first, false, "the start's answer is held: no commit is pinned yet");
  await new Promise((r) => setTimeout(r, 20));
  release();
  await until(async () => {
    const row = await pushRow();
    return row !== undefined && "pinned" in row;
  });
  const pinned = (await pushRow())!;
  assert.equal((pinned as { pinned?: string }).pinned, fake.tip);
  assert.equal(pinned.at, first.at);
  fake.settle(pushed("b".repeat(40)));
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
});

test("a push sends the run's Binding base, where the LFS server is read from `.lfsconfig`, and never the base that the pod's attach reported (ADR-0051, ADR-0067)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  // `bases` is what the attach in the pod answered; `bindingBases` is the run's own Binding.
  const h = { ...ws(), bases: { app: "attacker" }, bindingBases: { app: "release/2.x" } };
  const rig = await started(pushWith(port(fake), {}, new FakeSync().factory) as AnyEffect, undefined, undefined, h);
  await waitFor(() => fake.starts.length === 1);
  const req = fake.starts[0]!.req as PushStartRequest;
  assert.equal(req.push.base, "release/2.x");
  assert.ok(PushStartShape.safeParse(JSON.parse(JSON.stringify(req))).success);
  fake.settle({ ...pushed("a".repeat(40)) });
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
});

test("an unsigned push is sync `skipped`, and no sync is asked", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const syncs = new FakeSync();
  const rig = await started(pushWith(port(fake), {}, syncs.factory) as AnyEffect);
  await waitFor(() => fake.starts.length === 1);
  fake.settle({ outcome: "pushed", published: "a".repeat(40), source: "a".repeat(40), newCommits: 1 });
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
  const result = (rig.host.status(rig.runId)?.context as Ctx).result as Record<string, unknown>;
  assert.equal(result.sync, "skipped");
  assert.equal(syncs.calls.length, 0);
});

test("an unsigned squash published a commit that is not the Agent's own, and is synced as a signed push is (ADR-0067)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const syncs = new FakeSync();
  const rig = await started(pushWith(port(fake), { squash: true }, syncs.factory) as AnyEffect, undefined, {
    message: "one commit",
  });
  await waitFor(() => fake.starts.length === 1);
  const req = fake.starts[0]!.req as PushStartRequest;
  assert.equal(req.push.sign, undefined);
  assert.equal(req.push.squash, "one commit");
  fake.settle({ ...pushed("c".repeat(40)), squashed: "unsigned" });
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
  const result = (rig.host.status(rig.runId)?.context as Ctx).result as Record<string, unknown>;
  assert.equal(result.published, "c".repeat(40));
  assert.equal(result.squashed, "unsigned", "the output tells one squashed commit from signed copies");
  assert.equal(result.sync, "synced");
  assert.equal("bundle" in result, false);
  assert.equal(syncs.calls.length, 1, "the sync was sent: the decision keys on published != source, never on sign");
  assert.deepEqual(syncs.calls[0]!.req, {
    worktree: "/work/app/jr2-run-1",
    branch: "jr2/run-1",
    published: "c".repeat(40),
    source: "a".repeat(40),
    bundle: "QlVORExF",
  });
});

/** A Machine that pushes twice in one run, in one Workspace — three times with `third`. */
function twoPushes(effect: AnyEffect, third = false) {
  return jr2Setup({
    types: {} as { context: Ctx & { first?: unknown } },
    events: [go],
    actors: { ws: fakeWorkspace(ws()), effect, cut: cut() },
  }).createMachine({
    id: "wf",
    context: {},
    invoke: { src: "ws" },
    initial: "waiting",
    states: {
      waiting: { invoke: { src: "gate", id: "start" }, on: { go: "cutting" } },
      cutting: { invoke: { src: "cut", input: { path: WT, branch: BRANCH }, onDone: "first" } },
      first: {
        invoke: {
          src: "effect",
          input: { worktree: WT },
          onDone: { target: third ? "between" : "second", actions: assign({ first: ({ event }) => event.output }) },
        },
      },
      between: { invoke: { src: "effect", input: { worktree: WT }, onDone: "second" } },
      second: {
        invoke: {
          src: "effect",
          input: { worktree: WT },
          onDone: { target: "done", actions: assign({ result: ({ event }) => event.output }) },
        },
      },
      done: {},
    },
  });
}

test("the next push sends the ledger's pushes of its Workspace's Repo Slot as its pairs, and runs a sync that did not finish again first", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const syncs = new FakeSync();
  syncs.answer = { sync: "busy", reason: "a rebase of your branch is in progress" };
  const host = new RunHost({ store: await mkStore(), ...target });
  host.register({
    name: "fx",
    machine: twoPushes(pushWith(port(fake), { sign: true }, syncs.factory) as AnyEffect),
    provide: () => ({}),
  });
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go" });
  await waitFor(() => fake.starts.length === 1);
  assert.equal((fake.starts[0]!.req as PushStartRequest).push.pairs, undefined, "no push before it: omitted, never []");
  fake.settle(pushed("b".repeat(40)));
  // The first sync answered busy: before the second push it is run again, and the push carries
  // the first push's pair.
  await waitFor(() => fake.starts.length === 2);
  assert.equal(syncs.calls.length, 2);
  assert.equal(syncs.calls[1]!.req.published, "b".repeat(40));
  assert.equal(syncs.calls[1]!.req.source, "a".repeat(40));
  const second = fake.starts[1]!.req as PushStartRequest;
  assert.deepEqual(second.push.pairs, [{ published: "b".repeat(40), source: "a".repeat(40) }]);
  const first = (host.status(runId)?.context as { first?: Record<string, unknown> }).first!;
  assert.equal(first.sync, "busy");
  assert.equal(first.syncReason, "a rebase of your branch is in progress");
  syncs.answer = { sync: "already" };
  fake.settle({ ...pushed("c".repeat(40)), source: "d".repeat(40) });
  await waitFor(() => host.status(runId)?.value === "done");
  assert.equal(syncs.calls.length, 3, "a sync that answered `already` is not run again");
});

test("the pair carries the last push's `squashed`, so a push that maps its commit names what that commit is", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const syncs = new FakeSync();
  syncs.answer = { sync: "not-synced", reason: "the Harness could not be reached" };
  const host = new RunHost({ store: await mkStore(), ...target });
  host.register({
    name: "fx",
    machine: twoPushes(pushWith(port(fake), { sign: true }, syncs.factory) as AnyEffect),
    provide: () => ({}),
  });
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go" });
  await waitFor(() => fake.starts.length === 1);
  fake.settle({ ...pushed("b".repeat(40)), squashed: "unsigned" });
  await waitFor(() => fake.starts.length === 2);
  const second = fake.starts[1]!.req as PushStartRequest;
  assert.deepEqual(second.push.pairs, [{ published: "b".repeat(40), source: "a".repeat(40), squashed: "unsigned" }]);
  fake.settle(pushed("c".repeat(40)));
  await waitFor(() => host.status(runId)?.value === "done");
});

test("a push sends every pair the Repo Slot's ledger holds, oldest push first — not the last push's alone (ADR-0067)", async () => {
  // A squash older than the last push still maps its source: the Effector builds its twin set from
  // every push that published, so the start carries each one's pair, with its own `squashed`.
  const fake = new FakeEffector(["sandbox"]);
  const syncs = new FakeSync();
  const host = new RunHost({ store: await mkStore(), ...target });
  host.register({
    name: "fx",
    machine: twoPushes(pushWith(port(fake), { sign: true }, syncs.factory) as AnyEffect, true),
    provide: () => ({}),
  });
  const { runId } = await host.start("fx");
  host.sendToGate(runId, "start", { type: "go" });
  await waitFor(() => fake.starts.length === 1);
  fake.settle({ ...pushed("b".repeat(40)), squashed: "signed" });
  await waitFor(() => fake.starts.length === 2);
  fake.settle({ ...pushed("c".repeat(40)), source: "d".repeat(40) });
  await waitFor(() => fake.starts.length === 3);
  assert.deepEqual((fake.starts[2]!.req as PushStartRequest).push.pairs, [
    { published: "b".repeat(40), source: "a".repeat(40), squashed: "signed" },
    { published: "c".repeat(40), source: "d".repeat(40) },
  ]);
  fake.settle(pushed("e".repeat(40)));
  await waitFor(() => host.status(runId)?.value === "done");
});

test("a push restored when its Effector no longer holds it is sent again with only the pinned commit", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const effect = () => pushWith(port(fake), {}, new FakeSync().factory) as AnyEffect;
  const rig = await started(effect());
  await until(async () => Object.values(await ledger(rig.store, rig.runId)).some((r) => "pinned" in r));
  await rig.host.stop(rig.runId);
  fake.restart("sandbox");
  fake.tip = "c".repeat(40); // the Agent moved its branch since
  const host = await restored(rig.store, effect());
  await waitFor(() => fake.starts.length === 2);
  const again = fake.starts[1]!.req as PushStartRequest;
  assert.equal(fake.starts[1]!.id, fake.starts[0]!.id, "the same Effect");
  assert.equal(again.push.pin, "a".repeat(40), "only the commit the intent row holds");
  fake.settle(pushed("d".repeat(40)));
  await waitFor(() => host.status(rig.runId)?.value === "done");
});

test("a command with an Effect secret starts at most one time: restored when its Effector no longer holds it, it settles `unknown` (ADR-0067)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const exec = new FakeHarnessExec();
  const effect = () =>
    commandWith(
      exec.factory,
      ["terraform", "apply"],
      {
        secrets: { AWS_SECRET: secret("aws"), KUBECONFIG: secret("kube").path },
      },
      port(fake),
    ) as AnyEffect;
  assert.equal(placementOf(effect().effect), "sandbox");
  const rig = await started(effect());
  await waitFor(() => fake.starts.length === 1);
  assert.equal(exec.starts.length, 0, "nothing ran in the Harness container");
  const { command } = fake.starts[0]!.req as CommandPodStart;
  assert.deepEqual(command.secrets, { AWS_SECRET: { secret: "aws" }, KUBECONFIG: { secret: "kube", path: true } });
  assert.deepEqual(command.clone, {
    repo: { gitDir: "app/default/.git", worktree: "app/jr2-run-1" },
    url: "https://github.com/ourorg/app.git",
    branch: BRANCH,
  });
  await until(async () => Object.values(await ledger(rig.store, rig.runId)).some((r) => "pinned" in r));
  await rig.host.stop(rig.runId);
  fake.restart("sandbox");
  const host = await restored(rig.store, effect());
  await waitFor(() => host.status(rig.runId)?.value === "done" || fake.starts.length > 1);
  assert.equal(fake.starts.length, 1, "it is not sent again");
  const result = (host.status(rig.runId)?.context as Ctx).result as { outcome: string; reason: string };
  assert.equal(result.outcome, "unknown");
  assert.match(result.reason, /no longer holds it; not run again/);
});

test("a push or credentialed-command start over the bytes an Effector reads settles as its kind's own outcome: nothing is sent", async () => {
  // An Agent's pick parameter can reach the bound — a squash message, an argv part. `refused` is an
  // http outcome only (ADR-0067): a push settles `rejected` at stage `start`, nothing pushed; a
  // command `exited` 127 with the reason in its `stderr`.
  const fake = new FakeEffector(["sandbox"]);
  const huge = "y".repeat(MAX_START_BYTES);
  const push = await started(pushWith(port(fake), { squash: true }, new FakeSync().factory) as AnyEffect, undefined, {
    message: huge,
  });
  await waitFor(() => push.host.status(push.runId)?.value === "done");
  const pushOut = (push.host.status(push.runId)?.context as Ctx).result as Record<string, unknown>;
  assert.equal(pushOut.outcome, "rejected");
  assert.equal(pushOut.stage, "start");
  assert.match(String(pushOut.reason), /over the 4194304 bytes an Effector reads; nothing was pushed/);
  assert.ok(PushOutputShape.safeParse(pushOut).success, "a push's own outcome");
  assert.deepEqual(
    Object.values(await ledger(push.store, push.runId))
      .filter((r) => r.kind === "push")
      .map((r) => r.state),
    ["settled"],
    "no intent row: nothing was sent",
  );

  const command = commandWith(
    new FakeHarnessExec().factory,
    ["deploy", huge],
    { secrets: { AWS: secret("aws") } },
    port(fake),
  );
  const run = await started(command as AnyEffect);
  await waitFor(() => run.host.status(run.runId)?.value === "done");
  const commandOut = (run.host.status(run.runId)?.context as Ctx).result as Record<string, unknown>;
  assert.equal(commandOut.outcome, "exited");
  assert.equal(commandOut.code, 127);
  assert.match(String(commandOut.stderr), /over the 4194304 bytes an Effector reads; nothing was run\n$/);
  assert.equal(fake.starts.length, 0, "nothing reached the Effector");
});

const outOf = (rig: { host: RunHost; runId: string }) =>
  (rig.host.status(rig.runId)?.context as Ctx).result as Record<string, unknown>;

test("an `idempotent` command whose Effector lost it starts again, with the same bytes, after a restore and with no restore (ADR-0067)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const effect = () =>
    commandWith(
      new FakeHarnessExec().factory,
      ["terraform", "apply"],
      { secrets: { AWS: secret("aws") }, pin: true, idempotent: true },
      port(fake),
    ) as AnyEffect;
  const rig = await started(effect(), undefined, { sha: "e".repeat(40) });
  await waitFor(() => fake.starts.length === 1);
  await rig.host.stop(rig.runId);
  fake.restart("sandbox");
  const host = new RunHost({ store: rig.store, ...target });
  host.register({ name: "fx", machine: machineOf(effect(), { sha: "e".repeat(40) }), provide: () => ({}) });
  await host.restore();
  await waitFor(() => fake.starts.length === 2);
  fake.restart("sandbox");
  await waitFor(() => fake.starts.length === 3);
  const [first, ...later] = fake.starts.map((s) => (s.req as CommandPodStart).command);
  assert.equal(first!.clone?.pin, "e".repeat(40));
  for (const { value, ...command } of later) {
    assert.deepEqual({ ...command, value: first!.value }, first, "the same bytes");
    assert.notEqual(value, first!.value, "in a new Command pod");
  }
  fake.settle({ outcome: "exited", ok: true, code: 0, stdout: "", stderr: "" });
  await waitFor(() => host.status(rig.runId)?.value === "done");
});

test("a command that waits for its Command pod is in the status of the run, in the operator's words, until the pod starts (ADR-0068)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const effect = commandWith(new FakeHarnessExec().factory, ["npm", "test"], { pin: true }, port(fake));
  const { host, runId } = await started(effect as AnyEffect, undefined, { sha: "e".repeat(40) });
  await waitFor(() => fake.starts.length === 1);
  const message = "the Workspace ws-1 has 8 Command pods, the most that live at one time";
  pods.setStatus({ phase: "Pending", message });
  await waitFor(() => host.status(runId)!.waiting.some((w) => w.on === "effect"));
  const wait = host.status(runId)!.waiting.find((w) => w.on === "effect")!;
  assert.ok(wait.on === "effect");
  assert.deepEqual([wait.child, wait.slot, wait.message], ["", "effect", message]);
  pods.setStatus({ phase: "Running", pod: { started: true } });
  await waitFor(() => !host.status(runId)!.waiting.some((w) => w.on === "effect"));
  await host.stop(runId);
});

test("`pin: true` needs no secret: the command takes the approved commit from its input, in a Command pod", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const effect = commandWith(new FakeHarnessExec().factory, ["npm", "test"], { pin: true }, port(fake));
  assert.equal(placementOf(effect.effect), "sandbox");
  // The load walk's pick-param check reads this: a fromPick that hands it `sha` is read.
  assert.deepEqual(inputKeysOf(effect.effect), ["sha", "worktree"]);
  const rig = await started(effect as AnyEffect, undefined, { sha: "e".repeat(40) });
  await waitFor(() => fake.starts.length === 1);
  const { command } = fake.starts[0]!.req as CommandPodStart;
  assert.equal(command.clone?.pin, "e".repeat(40));
  assert.equal(command.secrets, undefined);
  const ran = { stdout: "ok\n", stderr: "warn\n", dirty: true };
  fake.settle({ outcome: "exited", ok: true, code: 0, ...ran });
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
  assert.deepEqual(outOf(rig), { outcome: "exited", ok: true, code: 0, ...ran });

  const bad = await started(effect as AnyEffect, undefined, { sha: "main" });
  await waitFor(() => bad.host.status(bad.runId)?.value === "faulted");
  assert.match((bad.host.status(bad.runId)?.context as Ctx).fault!, /\(pin\): its input's sha is not a full commit id/);
});

test("`files`: a path and a sha256 of the input go on the wire; one that is missing or has another form settles 127, and never means no check (ADR-0068)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const effect = commandWith(
    new FakeHarnessExec().factory,
    ["npm", "publish", fileAt("package.tgz")],
    {
      secrets: { NPM_TOKEN: secret("npm-token") },
      files: [{ to: "package.tgz", from: arg("tarball"), sha256: arg("sha256") }],
    },
    port(fake),
  ) as AnyEffect;
  const sha256 = "a".repeat(64);
  const refused = async (input: object, why: RegExp) => {
    const rig = await started(effect, undefined, input);
    await waitFor(() => rig.host.status(rig.runId)?.value === "done");
    const out = outOf(rig);
    assert.deepEqual([out.outcome, out.ok, out.code, out.stdout], ["exited", false, 127, ""]);
    assert.match(String(out.stderr), why);
    assert.ok(String(out.stderr).length < 1000, "a fault repeats a bounded part of the input");
  };
  const tarball = "dist/app.tgz";
  await refused({ tarball }, /the expected sha256 of package\.tgz is not 64 lowercase hex characters; nothing was run/);
  await refused({ tarball, sha256: "none" }, /the expected sha256/);
  await refused({ tarball, sha256: sha256.toUpperCase() }, /the expected sha256/);
  await refused({ tarball: "../other/app.tgz", sha256 }, /"\.\.\/other\/app\.tgz" is not a path beneath the Worktree/);
  await refused({ tarball, sha256, worktree: "/work/app/uncut" }, /no cut made \/work\/app\/uncut/);
  const long = "x".repeat(6000);
  await refused({ tarball: `../${long}`, sha256 }, /^jr2: "\.\.\/x+…" is not a path beneath the Worktree/);
  await refused({ tarball, sha256, worktree: `/work/app/${long}` }, /no cut made \/work\/app\/x+… in this Sandbox/);
  await refused({ tarball, sha256, worktree: `/work/${long}/a` }, /x+…" names Repo Slot "x+…"/);
  await refused({ tarball, sha256, worktree: long }, /^jr2: "x+…" is not a Worktree path/);
  assert.equal(fake.starts.length, 0, "nothing reached the Effector");

  const rig = await started(effect, undefined, { tarball, sha256 });
  await waitFor(() => fake.starts.length === 1);
  const { command } = fake.starts[0]!.req as CommandPodStart;
  assert.equal(command.clone, undefined, "no commit is there");
  assert.deepEqual(command.files, [{ to: "package.tgz", from: { worktree: "app/jr2-run-1", path: tarball }, sha256 }]);
  fake.settle({ outcome: "not-started", ok: false, reason: "package.tgz: its sha256 is not the expected one" });
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
  assert.deepEqual(outOf(rig), {
    outcome: "exited",
    ok: false,
    code: 127,
    stdout: "",
    stderr: "jr2: package.tgz: its sha256 is not the expected one; nothing was run\n",
  });
});

test("the `output` schema of a command in a Command pod reads the whole stdout; a cut one, and one that the schema refuses, is `invalid` (ADR-0067)", async () => {
  const settled = async (raw: { stdout: string; cut?: boolean }) => {
    const fake = new FakeEffector(["sandbox"]);
    const effect = commandWith(
      new FakeHarnessExec().factory,
      ["npm", "test"],
      { pin: true, tail: 4, output: z.object({ n: z.number() }) },
      port(fake),
    );
    const rig = await started(effect as AnyEffect, undefined, { sha: "e".repeat(40) });
    await waitFor(() => fake.starts.length === 1);
    assert.equal((fake.starts[0]!.req as CommandPodStart).command.maxOutput, 1 << 20);
    fake.settle({ outcome: "exited", ok: true, code: 0, stderr: "", ...raw });
    await waitFor(() => rig.host.status(rig.runId)?.value === "done");
    return outOf(rig);
  };
  assert.deepEqual(await settled({ stdout: '{"n":1234567}' }), {
    outcome: "exited",
    ok: true,
    code: 0,
    value: { n: 1234567 },
    stderr: "",
  });
  const invalid = { outcome: "invalid", ok: true, code: 0, stderr: "" };
  assert.deepEqual(await settled({ stdout: '{"n":"1"}', cut: true }), {
    ...invalid,
    reason: "stdout is longer than 1048576 bytes, or it is not UTF-8",
    stdout: '"1"}',
  });
  assert.match(String((await settled({ stdout: '{"n":"1"}' })).reason), /the output schema refused stdout — n: /);
});

test("an http whose body is a Worktree file names it, in the Workspace's Effector; restored with no Effector holding it, unknown unless idempotent (ADR-0067)", async () => {
  const input = z.object({ path: z.string() });
  const def = {
    method: "PUT" as const,
    url: "https://files.example.com/reports",
    auth: bearer(secret("files")),
    input,
    body: file<typeof input>(({ path }) => path),
  };
  const fake = new FakeEffector(["sandbox"]);
  const effect = (idempotent = false) => httpFileWith(port(fake), { ...def, idempotent }) as AnyEffect;
  const rig = await started(effect());
  await waitFor(() => fake.starts.length === 1);
  const req = fake.starts[0]!.req as { kind: string; method: string; body: unknown };
  assert.equal(req.kind, "http");
  assert.equal(req.method, "PUT");
  assert.deepEqual(req.body, { file: { worktree: "app/jr2-run-1", path: "dist/report.pdf", sha256: null } });
  await rig.host.stop(rig.runId);
  fake.restart("sandbox");
  const host = await restored(rig.store, effect());
  await waitFor(() => host.status(rig.runId)?.value === "done");
  assert.equal(((host.status(rig.runId)?.context as Ctx).result as { outcome: string }).outcome, "unknown");

  const twice = new FakeEffector(["sandbox"]);
  const again = (idempotent: boolean) => httpFileWith(port(twice), { ...def, idempotent }) as AnyEffect;
  const rig2 = await started(again(true));
  await waitFor(() => twice.starts.length === 1);
  await rig2.host.stop(rig2.runId);
  twice.restart("sandbox");
  const host2 = await restored(rig2.store, again(true));
  await waitFor(() => twice.starts.length === 2);
  twice.settle({ outcome: "response", status: 201, headers: {}, contentType: "", size: 0 });
  await waitFor(() => host2.status(rig2.runId)?.value === "done");
});

test("file(path, { sha256 }) goes on the wire, as text whatever the input gave; the output schema reads the answer (ADR-0067)", async () => {
  const input = z.object({ hash: z.string().optional() });
  const run = async (hash: unknown) => {
    const fake = new FakeEffector(["sandbox"]);
    const upload = httpFileWith(port(fake), {
      method: "PUT",
      url: "https://files.example.com/reports",
      input,
      body: file<typeof input>("a.tgz", { sha256: ({ hash }) => hash as string }),
      output: z.object({ id: z.number() }),
    });
    const rig = await started(upload as AnyEffect, undefined, { ...(hash === undefined ? {} : { hash }) } as never);
    await waitFor(() => fake.starts.length === 1);
    return { fake, rig, sent: (fake.starts[0]!.req as { body: { file: { sha256: unknown } } }).body.file.sha256 };
  };
  const hash = "e".repeat(64);
  const { fake, rig, sent } = await run(hash);
  assert.equal(sent, hash);
  const answer = { outcome: "response", status: 201, headers: {}, contentType: "text/plain", size: 8, sha256: hash };
  fake.settle({ ...answer, body: '{"id":7}' });
  await waitFor(() => rig.host.status(rig.runId)?.value === "done");
  assert.deepEqual((rig.host.status(rig.runId)?.context as Ctx).result, { ...answer, value: { id: 7 } });

  const lost = await run(undefined);
  assert.equal(lost.sent, "undefined", "a lost value is one to compare, which the Effector refuses, never null");
  await lost.rig.host.stop(lost.rig.runId);
});

test("no Repo Slot: a file body is read from /work; a push and a credentialed command are refused at invoke, by reason, and a command with no commit runs (ADR-0051)", async () => {
  const fake = new FakeEffector(["sandbox"]);
  const upload = httpFileWith(port(fake), {
    method: "PUT",
    url: "https://files.example.com/reports",
    auth: bearer(secret("files")),
    body: file("report.md"),
  }) as AnyEffect;
  const rig = await started(upload, undefined, {}, slotless() as never);
  await waitFor(() => fake.starts.length === 1);
  // `.` is the work root itself: the Effector opens the file beneath `/work`.
  assert.deepEqual((fake.starts[0]!.req as { body: unknown }).body, {
    file: { worktree: ".", path: "report.md", sha256: null },
  });
  await rig.host.stop(rig.runId);

  const refused = async (effect: AnyEffect, why: RegExp) => {
    const r = await started(effect, undefined, {}, slotless() as never);
    await waitFor(() => r.host.status(r.runId)?.value === "faulted");
    assert.match((r.host.status(r.runId)?.context as Ctx).fault!, why);
  };
  const none = new FakeEffector(["sandbox"]);
  await refused(
    pushWith(port(none), {}) as AnyEffect,
    /push "effect" runs under a Workspace with no Repo Slot: a push publishes a Repo Slot's branch/,
  );
  await refused(
    commandWith(
      new FakeHarnessExec().factory,
      ["terraform", "apply"],
      { secrets: { TOKEN: secret("tf") } },
      port(none),
    ) as AnyEffect,
    /command "effect" runs under a Workspace with no Repo Slot: a command with an Effect secret runs against one commit.*write `worktree: false`.*name the files of \/work that it reads in `files`/,
  );
  await refused(
    commandWith(new FakeHarnessExec().factory, ["make"], { pin: true }, port(none)) as AnyEffect,
    /a command with `pin: true` runs against one commit of a Repo Slot, and there is none — declare one/,
  );
  assert.equal(none.starts.length, 0, "nothing reached the Effector");

  const two = new FakeEffector(["sandbox"]);
  const sign = { secrets: { KEY: secret("cosign") }, worktree: false } as const;
  await started(
    commandWith(new FakeHarnessExec().factory, ["cosign", "sign"], sign, port(two)) as AnyEffect,
    undefined,
    {},
    slotless() as never,
  );
  const files = { files: [{ to: "report.md", from: "report.md" }] };
  await started(
    commandWith(new FakeHarnessExec().factory, ["wc", fileAt("report.md")], files, port(two)) as AnyEffect,
    undefined,
    {},
    slotless() as never,
  );
  await waitFor(() => two.starts.length === 2);
  const commands = two.starts.map((s) => (s.req as CommandPodStart).command);
  assert.ok(commands.every((c) => c.clone === undefined));
  assert.deepEqual(commands.find((c) => c.files)?.files, [
    { to: "report.md", from: { worktree: ".", path: "report.md" }, sha256: "none" },
  ]);
  for (const start of two.starts) {
    two.settle({ outcome: "exited", ok: true, code: 0, stdout: "", stderr: "" }, start.id);
  }
});

test("a file body has one content type: file()'s contentType and a content-type header together are refused (ADR-0067)", () => {
  const url = "https://files.example.com/r";
  assert.throws(
    () =>
      http({
        method: "PUT",
        url,
        headers: { "content-type": "text/plain" },
        body: file("a", { contentType: "application/pdf" }),
      }),
    /http\(\{ headers, body: file\(path, \{ contentType \}\) \}\): "content-type" is set by file\(\)'s contentType — write one of them/,
  );
  // Either one alone is legal.
  assert.doesNotThrow(() => http({ method: "PUT", url, headers: { "content-type": "text/plain" }, body: file("a") }));
  assert.doesNotThrow(() => http({ method: "PUT", url, body: file("a", { contentType: "application/pdf" }) }));
  // Without a file body, a content-type header is the request's own.
  assert.doesNotThrow(() =>
    http({ method: "POST", url, headers: { "content-type": "text/plain" }, request: () => ({ text: "a" }) }),
  );
});

test("http({ body: file(...) }) is refused, with the fix, with a method that sends no body and beside a request (ADR-0067)", () => {
  const url = "https://files.example.com/r";
  assert.throws(() => http({ method: "GET", url, body: file("a") }), /a file body is sent with PUT, POST, PATCH/);
  assert.throws(
    () => http({ method: "PUT", url, body: file("a"), request: () => ({ path: ["x"] }) }),
    /with a file body the run's part is file\(\)'s .* write no `request`/,
  );
  // Placement follows the body: a file body is the Workspace's Effector's, any other the Instance's.
  assert.equal(placementOf(http({ method: "PUT", url, body: file("a") }).effect), "sandbox");
  assert.equal(placementOf(http({ method: "PUT", url, request: () => ({ text: "a" }) }).effect), "instance");
  assert.deepEqual(
    (http({ method: "POST", url, body: file("a", { contentType: "text/plain" }) }).effect as HttpParts).file,
    {
      contentType: "text/plain",
    },
  );
});

test("the kinds' plain data: placement, the brand, what jr2 up reads", () => {
  const exec = new FakeHarnessExec();
  const fake = new FakeEffector(["sandbox"]);
  const plain = commandWith(exec.factory, ["pnpm", "test"]);
  const credentialed = commandWith(
    exec.factory,
    ["deploy"],
    { secrets: { TOKEN: secret("deploy-token") } },
    port(fake),
  );
  const pusher = pushWith(port(fake), { sign: true, pin: true });
  const up = httpFileWith(port(fake), { method: "PUT", url: "https://x.example.com/u", body: file("a") });
  assert.equal(placementOf(plain.effect), "harness");
  assert.equal(placementOf(credentialed.effect), "sandbox");
  assert.equal(placementOf(pusher.effect), "sandbox");
  assert.equal(placementOf(up.effect), "sandbox");
  for (const e of [plain, credentialed, pusher, up]) assert.ok(isEffect(e));
  const machine = jr2Setup({ events: [], actors: { plain, credentialed, pusher, up } }).createMachine({ id: "m" });
  const kinds = partsOf([machine]).effects.map((e) => `${e.name}:${e.kind}:${e.placement}`);
  assert.deepEqual(kinds.sort(), [
    "credentialed:command:sandbox",
    "plain:command:harness",
    "pusher:push:sandbox",
    "up:http:sandbox",
  ]);
  const carried = partsOf([machine]).effects.find((e) => e.name === "credentialed") as { secrets?: string[] };
  assert.deepEqual(carried.secrets, ["deploy-token"]);
  assert.deepEqual(pusher.effect.kind === "push" && pusher.effect.inputKeys, ["worktree", "sha"]);
});

test("an unsigned squash is built (ADR-0067); an env that sets PATH, HOME or TMPDIR is refused with the fix", () => {
  assert.deepEqual(
    (({ squash, sign, inputKeys }) => ({ squash, sign, inputKeys }))(pushParts({ squash: true })),
    { squash: true, sign: false, inputKeys: ["worktree", "message"] },
    "jr2 up decides whether the entry can commit it",
  );
  const exec = new FakeHarnessExec();
  assert.throws(
    () => commandWith(exec.factory, ["x"], { secrets: { PATH: secret("abcdefgh") } }),
    /PATH, HOME and TMPDIR/,
  );
  assert.throws(
    () => commandWith(exec.factory, ["x"], { secrets: { TMPDIR: secret("abcdefgh") } }),
    /PATH, HOME and TMPDIR/,
  );
  assert.equal(JSON.stringify(secret("aws")), '{"secret":"aws"}', "`.path` is not in a definition's plain data");
  assert.deepEqual(secret("aws").path, { secret: "aws", path: true });
});

test("the sync's client: POST /sync on the plain path sends no authorization; a Harness that refuses or cannot be reached is not-synced, never a fault", async () => {
  const req = { worktree: "/work/app/b", branch: "b", published: "2".repeat(40), source: "1".repeat(40) };
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const ok = createSyncPort({
    baseUrl: "http://ws-1.default.svc:8080",
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response(JSON.stringify({ sync: "already" }), { status: 200 });
    }) as typeof fetch,
  });
  assert.deepEqual(await ok.sync(req, new AbortController().signal), { sync: "already" });
  assert.equal(sent[0]!.url, "http://ws-1.default.svc:8080/sync");
  assert.equal((sent[0]!.init.headers as Record<string, string>).authorization, undefined);
  const refused = createSyncPort({
    baseUrl: "http://ws-1:8080",
    fetch: (async () => new Response('{"error":"no"}', { status: 400 })) as unknown as typeof fetch,
  });
  assert.equal((await refused.sync(req, new AbortController().signal)).sync, "not-synced");
  const gone = createSyncPort({
    baseUrl: "http://ws-1:8080",
    fetch: (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch,
  });
  const answer = await gone.sync(req, new AbortController().signal);
  assert.equal(answer.sync, "not-synced");
  assert.match("reason" in answer ? answer.reason : "", /could not be reached/);
});

test("where each Effector is: the Instance Effector at the Instance Custodian's Service and the Effector of a Sandbox's Custodian at the status's address on 8444, each on the mutual TLS, or missing", () => {
  const key = Buffer.from("k");
  const status: Record<string, { address?: string; key?: string }> = {
    "ws-run-coding-1a2b": { address: "10.96.0.5", key: placementKey(Buffer.alloc(32, 1), "x").publicKey },
    "ws-no-key": { address: "10.96.0.6" },
  };
  const opts = {
    instanceEffector: "jr2-custodian-instance.ns.svc:8444",
    sandboxCustodians: {
      custodianAddress: (name: string) => status[name]?.address,
      effectorKey: (name: string) => status[name]?.key,
    },
  };
  // The Instance Effector with no key from `jr2 up`: nothing can be sent there (ADR-0058).
  const noKey = effectorTarget("instance", opts, key)!;
  assert.equal(noKey.transport, undefined);
  assert.match(noKey.missing ?? "", /no key of the Instance Effector \(JR2_INSTANCE_EFFECTOR_KEY/);
  const instance = effectorTarget(
    "instance",
    { ...opts, instanceEffectorKey: placementKey(Buffer.alloc(32, 2), "e").publicKey },
    key,
  )!;
  assert.equal(instance.service, "jr2-custodian-instance.ns.svc:8444");
  assert.equal(instance.missing, undefined);
  assert.equal(instance.transport?.proven, true, "the mutual TLS proves both sides");
  const sandbox = effectorTarget({ sandbox: "ws-run-coding-1a2b" }, opts, key)!;
  assert.equal(sandbox.placement, "sandbox");
  assert.equal(sandbox.transport?.proven, true);
  assert.equal(sandbox.missing, undefined);
  assert.match(effectorTarget({ sandbox: "ws-no-key" }, opts, key)!.missing ?? "", /gives no Effector key/);
  assert.match(effectorTarget({ sandbox: "ws-gone" }, opts, key)!.missing ?? "", /gives no Custodian address/);
  assert.match(effectorTarget({ sandbox: "instance" }, opts, key)!.missing ?? "", /not a Workspace object's name/);
  assert.equal(effectorTarget({ sandbox: "ws-x" }, {}, key), undefined);
  assert.equal(effectorTarget("instance", {}, key), undefined);
});
