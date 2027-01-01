// A push names a Worktree; its branch is the cut's row. The real `drive` for a
// cut and a push, a fake Harness and a fake Effector. What the Effector is asked is what would reach
// a remote.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { assign, type AnyStateMachine } from "xstate";
import { commandWith } from "../../src/effects/command-effect.ts";
import { httpFileWith, pushWith } from "../../src/effects/sandbox-effect.ts";
import { secret, file } from "../../src/effects/http-parts.ts";
import { RunHost, type WorkflowDef } from "../../src/runs/run-host.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { dropSavedTails, lastPushOf, publishedInRun, pushPairsOf, type EffectRow } from "../../src/effects/effect.ts";
import { worktreeWith } from "../../src/effects/worktree.ts";
import { FakeHarnessExec, fakeWorkspace, handles } from "../_effects.ts";
import { FakeEffector } from "../_effector.ts";
import { createEffectorClient } from "../../src/effects/effector-wire.ts";
import type { SnapshotStore } from "../../src/runs/snapshot-store.ts";
import type { AmbientHandles } from "../../src/turns/ambient.ts";
import { mkStore, waitFor } from "../_fixtures.ts";

const SHA = "b".repeat(40);
const ambient = {
  ...handles({ app: "/work/app", docs: "/work/docs" }),
  bindings: { app: "https://example.test/app.git", docs: "https://example.test/docs.git" },
};
const exited = (a: unknown) => ({ outcome: "exited" as const, code: 0, tail: JSON.stringify(a) });
const ready = (path: string, branch: string | null, slot = "app") => ({
  outcome: "ready",
  slot,
  path,
  branch,
  head: "a".repeat(40),
  found: "none",
});

type Rig = ReturnType<typeof rig>;
const hosts: RunHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) for (const run of host.list()) await host.stop(run.runId);
});
const target = { effector: () => ({ placement: "sandbox" as const, service: "ws-1:8082" }) };
const port = (fake: FakeEffector) => () => createEffectorClient({ transport: fake.transport });

/** Cut `cutInput`, then run `effect` with `input`. */
function rig(cutInput: unknown, effect: unknown, input: unknown, cutOptions: Parameters<typeof worktreeWith>[1] = {}) {
  const harness = new FakeHarnessExec();
  const effector = new FakeEffector();
  const machine = jr2Setup({
    types: {} as { context: { out?: unknown } },
    actors: {
      ws: fakeWorkspace(ambient),
      cut: worktreeWith(harness.factory, cutOptions),
      act: (effect as (e: FakeEffector) => never)(effector),
    },
  }).createMachine({
    id: "wf",
    context: {},
    invoke: { src: "ws" },
    initial: "cutting",
    states: {
      cutting: { invoke: { src: "cut", input: cutInput as never, onDone: "acting" } },
      acting: {
        invoke: {
          src: "act",
          input: (() => input) as never,
          onDone: { target: "done", actions: assign({ out: ({ event }) => event.output }) },
          onError: {
            target: "done",
            actions: ({ event }) => console.log("DEFECT", event.error),
          },
        },
      },
      done: {},
    },
  }) as unknown as AnyStateMachine;
  const def: WorkflowDef = { name: "fx", machine, provide: () => ({}) };
  return { harness, effector, def };
}

async function run(r: Rig, answer: unknown, store?: SnapshotStore) {
  const host = new RunHost({ store: store ?? (await mkStore()), ...target });
  hosts.push(host);
  host.register(r.def);
  const { runId } = await host.start("fx");
  await waitFor(() => r.harness.starts.length === 1);
  r.harness.settle(exited(answer));
  await waitFor(() => host.status(runId)?.value === "done" || r.effector.starts.length > 0).catch((e) => {
    console.log(JSON.stringify(host.status(runId)));
    throw e;
  });
  return { host, runId };
}

const pushed = () => ({ outcome: "pushed", published: SHA, source: SHA, newCommits: 1 });
const pushEffect =
  (options = {}) =>
  (e: FakeEffector) =>
    pushWith(port(e), options);

test("the push's branch is the cut's, not a word of any input; a `git switch` in the pod changes nothing", async () => {
  const r = rig({ path: "/work/app/run", branch: "fix/one" }, pushEffect({ slot: "app" }), {
    worktree: "/work/app/run",
  });
  await run(r, ready("/work/app/run", "fix/one"));
  await waitFor(() => r.effector.starts.length === 1);
  const start = r.effector.starts[0]!.req as { push: { branch: string; repo: { worktree: string; gitDir: string } } };
  assert.equal(start.push.branch, "fix/one");
  assert.equal(start.push.repo.worktree, "app/run");
  assert.equal(start.push.repo.gitDir, "app/default/.git");
});

test('the first push of a cut with `expect: "new"` asks the Effector for a branch that the remote does not hold; another cut\'s push does not', async () => {
  const fresh = rig(
    { path: "/work/app/run", branch: "fix/one" },
    pushEffect({ slot: "app" }),
    { worktree: "/work/app/run" },
    {
      expect: "new",
    },
  );
  await run(fresh, ready("/work/app/run", "fix/one"));
  await waitFor(() => fresh.effector.starts.length === 1);
  assert.equal((fresh.effector.starts[0]!.req as { push: { fresh?: boolean } }).push.fresh, true);
  const plain = rig({ path: "/work/app/run", branch: "fix/one" }, pushEffect({ slot: "app" }), {
    worktree: "/work/app/run",
  });
  await run(plain, ready("/work/app/run", "fix/one"));
  await waitFor(() => plain.effector.starts.length === 1);
  assert.equal((plain.effector.starts[0]!.req as { push: { fresh?: boolean } }).push.fresh, undefined);
});

/** A cut with `expect: "new"` of `fix/one`, then a push of it, in a Workspace with `h`. */
function cutAndPush(harness: FakeHarnessExec, effector: FakeEffector, h: AmbientHandles, path: string, then?: unknown) {
  const slot = Object.keys(h.repos)[0]!;
  return jr2Setup({
    types: {} as { context: Record<string, never> },
    actors: {
      ws: fakeWorkspace(h),
      cut: worktreeWith(harness.factory, { expect: "new" }),
      push: pushWith(port(effector), { slot }),
      then: (then ?? fakeWorkspace(h)) as never,
    },
  }).createMachine({
    id: h.sandbox,
    context: {},
    invoke: { src: "ws" },
    initial: then ? "first" : "cutting",
    states: {
      first: { invoke: { src: "then", input: undefined, onDone: "cutting" } },
      cutting: { invoke: { src: "cut", input: { path, branch: "fix/one" } as never, onDone: "pushing" } },
      pushing: { invoke: { src: "push", input: { worktree: path } as never, onDone: "done" } },
      done: { type: "final" },
    },
  });
}

test('the empty lease of `expect: "new"` goes on the first push of the RUN: a nested Workspace\'s push of the branch of the same Repo makes the push around it a later one', async () => {
  // The nested Workspace names the Repo another way, in a slot of another name: one identity.
  const nested = (url: string) => ({
    endpoint: "http://ws-child.invalid",
    sandbox: "ws-child",
    repos: { src: "/work/src" },
    bindings: { src: url },
  });
  for (const [url, fresh] of [
    ["git@example.test:app.git", undefined],
    ["https://example.test/other.git", true],
  ] as const) {
    const harness = new FakeHarnessExec();
    const effector = new FakeEffector();
    const child = cutAndPush(harness, effector, nested(url), "/work/src/final");
    const machine = cutAndPush(harness, effector, ambient, "/work/app/run", child) as unknown as AnyStateMachine;
    const host = new RunHost({ store: await mkStore(), ...target });
    hosts.push(host);
    host.register({ name: "fx", machine, provide: () => ({}) });
    const { runId } = await host.start("fx");
    await waitFor(() => harness.starts.length === 1);
    harness.settle(exited(ready("/work/src/final", "fix/one", "src")));
    await waitFor(() => effector.starts.length === 1);
    const first = effector.starts[0]!.req as { push: { fresh?: boolean } };
    assert.equal(first.push.fresh, true, "the run's first push of the branch");
    effector.settle(pushed());
    await waitFor(() => harness.starts.length === 2);
    harness.settle(exited(ready("/work/app/run", "fix/one")));
    await waitFor(() => effector.starts.length === 2);
    const second = effector.starts[1]!.req as { push: { fresh?: boolean } };
    assert.equal(second.push.fresh, fresh, url);
    effector.settle(pushed());
    // The root reached its final state: the run ended.
    await waitFor(() => host.status(runId) === undefined);
  }
});

test("publishedInRun: only a push that published this branch of this Repo, by its identity, counts", () => {
  const row = (url: string | undefined, branch = "fix/1", outcome = "pushed"): EffectRow => ({
    state: "settled",
    kind: "push",
    slot: "push",
    sandbox: "ws-child",
    repo: "app",
    ...(url !== undefined ? { url } : {}),
    branch,
    output: { outcome, published: SHA, source: SHA },
    at: "1",
  });
  const me = { url: "https://example.test/app.git", branch: "fix/1" };
  const cases: Array<[string, EffectRow, boolean]> = [
    ["the same Repo, spelt in ssh", row("git@example.test:app.git"), true],
    ["one slot name, another Repo", row("https://example.test/other.git"), false],
    ["another branch", row(me.url, "fix/2"), false],
    ["a push that the empty lease rejected", row(me.url, "fix/1", "rejected"), false],
    ["a row with no url", row(undefined), false],
    ["a url that names no Repo", row("not a url at all"), false],
  ];
  for (const [what, r, want] of cases) assert.equal(publishedInRun({ a: r }, me), want, what);
  assert.equal(publishedInRun({ a: row(me.url) }, me, "a"), false, "never this Effect's own row");
  assert.equal(publishedInRun({ a: row(me.url) }, { url: undefined, branch: "fix/1" }), false, "a push with no url");
});

const rejected = async (cutInput: unknown, answer: unknown, input: unknown, options = { slot: "app" }) => {
  const r = rig(cutInput, pushEffect(options), input);
  const { host, runId } = await run(r, answer);
  await waitFor(() => host.status(runId)?.value === "done");
  assert.equal(r.effector.starts.length, 0, "nothing went to the Effector");
  const out = (host.status(runId)?.context as { out: { outcome: string; stage: string; reason: string } }).out;
  assert.equal(out.outcome, "rejected");
  assert.equal(out.stage, "start");
  return out.reason;
};

test("no row: a Worktree no cut made, default/ included, settles `rejected` at start", async () => {
  const cut = { path: "/work/app/run", branch: "fix/one" };
  const answer = ready("/work/app/run", "fix/one");
  assert.match(await rejected(cut, answer, { worktree: "/work/app/default" }), /no cut made/);
  assert.match(await rejected(cut, answer, { worktree: "/work/app/other" }), /no cut made/);
});

test("a row of another slot: `rejected`", async () => {
  const cut = { path: "/work/docs/run", branch: "fix/one" };
  const reason = await rejected(cut, ready("/work/docs/run", "fix/one", "docs"), { worktree: "/work/docs/run" });
  assert.match(reason, /of Repo Slot "docs", not of "app"/);
});

test("traversal and a bad shape: `rejected`", async () => {
  const cut = { path: "/work/app/run", branch: "fix/one" };
  const answer = ready("/work/app/run", "fix/one");
  assert.match(await rejected(cut, answer, { worktree: "/work/app/../docs/x" }), /not a Worktree path/);
  assert.match(await rejected(cut, answer, { worktree: "/work/app/run/" }), /not a Worktree path/);
  assert.match(await rejected(cut, answer, { worktree: undefined }), /not a Worktree path/);
});

test("a detached Worktree publishes nothing: `rejected`, and the name of why", async () => {
  const cut = { path: "/work/app/review", detach: "a".repeat(40) };
  const reason = await rejected(cut, ready("/work/app/review", null), { worktree: "/work/app/review" });
  assert.match(reason, /detached/);
});

test("a credentialed command has the same row check: exited 127, nothing sent", async () => {
  const effect = (e: FakeEffector) =>
    commandWith(new FakeHarnessExec().factory, ["deploy"], { secrets: { TOKEN: secret("t") } }, port(e));
  const r = rig({ path: "/work/app/run", branch: "b" }, effect, { worktree: "/work/app/default" });
  const { host, runId } = await run(r, ready("/work/app/run", "b"));
  await waitFor(() => host.status(runId)?.value === "done");
  assert.equal(r.effector.starts.length, 0);
  const out = (host.status(runId)?.context as { out: { outcome: string; code: number; stderr: string } }).out;
  assert.equal(out.code, 127);
  assert.match(out.stderr, /no cut made/);
});

test("an http file body has the same row check: `refused`, nothing sent", async () => {
  const effect = (e: FakeEffector) =>
    httpFileWith(port(e), { method: "PUT", url: "https://x.test/up", body: file("report.md") });
  const r = rig({ path: "/work/app/run", branch: "b" }, effect, { worktree: "/work/docs/x" });
  const { host, runId } = await run(r, ready("/work/app/run", "b"));
  await waitFor(() => host.status(runId)?.value === "done");
  assert.equal(r.effector.starts.length, 0);
  const out = (host.status(runId)?.context as { out: { outcome: string; reason: string } }).out;
  assert.equal(out.outcome, "refused");
  assert.match(out.reason, /no cut made/);
});

test("a settled row keeps slot, path and branch after its tail is dropped", () => {
  const rows: Record<string, EffectRow> = {
    c: {
      state: "settled",
      kind: "command",
      slot: "cut",
      sandbox: "s",
      repo: "app",
      cut: { path: "/work/app/run", branch: "fix" },
      output: { outcome: "ready", stdout: "long", stderr: "long", value: {} },
      at: "1",
    },
  };
  dropSavedTails(rows, {});
  const row = rows.c as Extract<EffectRow, { state: "settled" }>;
  assert.deepEqual(row.cut, { path: "/work/app/run", branch: "fix" });
  assert.equal(row.repo, "app");
  assert.deepEqual(row.output, { outcome: "ready" });
});

test("the ledger key is (slot, branch): two branches of one slot have two pair lists", () => {
  const row = (branch: string, published: string, at: string): EffectRow => ({
    state: "settled",
    kind: "push",
    slot: "p",
    sandbox: "s",
    repo: "app",
    branch,
    output: { outcome: "pushed", published, source: "x".repeat(40) },
    at,
  });
  const rows = { a: row("one", "1".repeat(40), "1"), b: row("two", "2".repeat(40), "2") };
  assert.equal(lastPushOf(rows, "s", "app", "one")?.rowId, "a");
  assert.equal(lastPushOf(rows, "s", "app", "two")?.rowId, "b");
  assert.deepEqual(
    pushPairsOf(rows, "s", "app", "one").map((p) => p.published),
    ["1".repeat(40)],
  );
});

test("a restored pinned push: it goes again with only its commit, to the row's branch", async () => {
  const store = await mkStore();
  const options = { slot: "app", pin: true };
  const input = { worktree: "/work/app/run", sha: SHA };
  const r = rig({ path: "/work/app/run", branch: "fix/one" }, pushEffect(options), input);
  const { host, runId } = await run(r, ready("/work/app/run", "fix/one"), store);
  await waitFor(() => r.effector.starts.length === 1);
  // The restart reads the saved row, so the row is saved first.
  for (let tries = 0; ; tries++) {
    const saved = (await store.load(runId))?.snapshot as { effects?: object } | undefined;
    if (saved?.effects !== undefined) break;
    assert.ok(tries < 2_000, "the push's row was saved");
    await new Promise((r) => setTimeout(r, 5));
  }
  await host.stop(runId);
  r.effector.restart("effector-a");

  const again = new RunHost({ store, ...target });
  hosts.push(again);
  again.register(r.def);
  await again.restore();
  await waitFor(() => r.effector.starts.length === 2);
  const start = r.effector.starts[1]!.req as { push: { branch: string; pin: string } };
  assert.equal(start.push.branch, "fix/one");
  assert.equal(start.push.pin, SHA);
  r.effector.settle(pushed());
  await waitFor(() => again.status(runId)?.value === "done");
});
