// The title of a run (ADR-0009, ADR-0031): the one that its start gives is the only one; a run that
// got none gets one from the model of `titles`, and does not wait for it.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "xstate";
import type { TitleRequest } from "@jr2/agent-protocol/wire";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { observe, RunHost, type WorkflowDef } from "../../src/runs/run-host.ts";
import { RunTitles, titleInput, TITLES_AT_ONCE } from "../../src/runs/run-titles.ts";
import { TitleFailed } from "../../src/turns/harness-client.ts";
import { mkStore, waitFor } from "../_fixtures.ts";

const hosts: RunHost[] = [];
after(async () => {
  for (const host of hosts) {
    for (const s of host.list()) await host.stop(s.runId);
    await host.close();
  }
});

const waits = jr2Setup({}).createMachine({
  id: "waits",
  description: "Reviews one pull request.",
  initial: "waiting",
  states: { waiting: {} },
});
const ends = setup({}).createMachine({ id: "ends", initial: "done", states: { done: { type: "final" } } });
const def = (name: string, machine: unknown): WorkflowDef => ({ name, machine: machine as never, provide: () => ({}) });

/** A host whose Instance Harness is `write`. */
async function hostWith(write: (ask: TitleRequest) => Promise<string>, opts: { model?: string } = { model: "v/fast" }) {
  const asks: TitleRequest[] = [];
  const store = await mkStore();
  const host = new RunHost({
    store,
    instanceHarness: "http://instance-harness",
    titles: () => (ask: TitleRequest) => (asks.push(ask), write(ask)),
  } as never);
  hosts.push(host);
  if (opts.model) host.useConfig({ titles: { model: opts.model } });
  host.register(def("waits", waits));
  host.register(def("ends", ends));
  return { host, asks, store };
}

test("a run with no title gets one from the model, and the start does not wait for it", async () => {
  let answer!: (title: string) => void;
  const { host, asks } = await hostWith(() => new Promise((resolve) => (answer = resolve)));
  const { runId } = await host.start("waits", { pr: 42 });
  assert.equal(host.status(runId)!.title, undefined);
  assert.deepEqual(asks, [
    { model: "v/fast", workflow: "waits", description: "Reviews one pull request.", input: '{"pr":42}' },
  ]);
  answer("Review of\nPR 42 ");
  await waitFor(() => host.status(runId)!.title !== undefined);
  const status = host.status(runId)!;
  assert.deepEqual([status.title, status.titleGenerated], ["Review of PR 42", true]);
  // The open band has no title: a title can say what the input says (ADR-0014).
  assert.ok(!JSON.stringify(observe(status)).includes("PR 42"));
  const [row] = (await host.history({ workflow: "waits", live: true, limit: 10 }, "all")).runs;
  assert.deepEqual([row!.title, row!.titleGenerated], ["Review of PR 42", true]);
});

test("a title that the start gives is the only one: no model is asked", async () => {
  const { host, asks } = await hostWith(async () => "from the model");
  const { runId } = await host.start("waits", { pr: 42 }, { title: "  Mine\n" });
  const status = host.status(runId)!;
  assert.deepEqual([status.title, status.titleGenerated], ["Mine", undefined]);
  assert.deepEqual(asks, []);
});

test("no title is asked for a run with no input, and none with no `titles` in the config", async () => {
  const { host, asks } = await hostWith(async () => "t");
  await host.start("waits");
  const plain = await hostWith(async () => "t", {});
  await plain.host.start("waits", { pr: 42 });
  assert.deepEqual([asks, plain.asks], [[], []]);
});

test("a run that ended before its title came gets it in the saved record", async () => {
  let answer!: (title: string) => void;
  const { host } = await hostWith(() => new Promise((resolve) => (answer = resolve)));
  const { runId } = await host.start("ends", { pr: 7 });
  await waitFor(() => host.status(runId) === undefined);
  answer("PR 7");
  let title: string | undefined;
  for (let i = 0; i < 200 && title === undefined; i++) {
    title = (await host.read(runId))?.title;
    if (title === undefined) await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(title, "PR 7");
  const found = (await host.history({ find: "pr 7", live: true, ended: ["done"], limit: 10 }, "all")).runs;
  assert.deepEqual(
    found.map((r) => [r.runId, r.title, r.titleGenerated]),
    [[runId, "PR 7", true]],
    "the title finds the run, in any case",
  );
});

test("a title stays over a restart, also one that the start gave", async () => {
  const { host, store } = await hostWith(async () => "by the model");
  const mine = await host.start("waits", { pr: 1 }, { title: "mine" });
  const other = await host.start("waits", { pr: 2 });
  await waitFor(() => host.status(other.runId)!.title !== undefined);
  await host.close();
  const next = new RunHost({ store });
  hosts.push(next);
  next.register(def("waits", waits));
  await next.restore();
  assert.equal(next.status(mine.runId)?.title, "mine");
  assert.deepEqual([next.status(other.runId)?.title, next.status(other.runId)?.titleGenerated], ["by the model", true]);
});

// --- The queue --------------------------------------------------------------------------------------

const ask = (runId: string) => ({ runId, workflow: "w", input: "{}" });

test("a Harness that is away is asked again, and a refusal is not", async () => {
  const given: string[] = [];
  let tries = 0;
  const titles = new RunTitles({
    write: async () => {
      if (++tries < 3) throw new TitleFailed("away", true);
      return "here";
    },
    give: (run, title) => given.push(`${run} ${title}`),
    waitsMs: [1, 1, 1],
  });
  titles.model = "v/m";
  titles.ask(ask("r1"));
  await waitFor(() => given.length === 1);
  assert.deepEqual([given, tries], [["r1 here"], 3]);

  let refused = 0;
  const no = new RunTitles({
    write: async () => {
      refused++;
      throw new TitleFailed("no such model", false);
    },
    give: () => assert.fail("no title came"),
    waitsMs: [1, 1, 1],
  });
  no.model = "v/m";
  no.ask(ask("r2"));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(refused, 1);
});

test("at most TITLES_AT_ONCE questions at one time, and a close ends each of them", async () => {
  let open = 0;
  let most = 0;
  const release: Array<() => void> = [];
  const given: string[] = [];
  const titles = new RunTitles({
    write: async () => {
      most = Math.max(most, ++open);
      await new Promise<void>((resolve) => release.push(resolve));
      open--;
      return "t";
    },
    give: (run) => given.push(run),
  });
  titles.model = "v/m";
  for (let i = 0; i < 10; i++) titles.ask(ask(`r${i}`));
  assert.equal(release.length, TITLES_AT_ONCE);
  while (given.length < 6) {
    release.shift()?.();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(most, TITLES_AT_ONCE);
  titles.close();
  for (const go of release.splice(0)) go();
  await new Promise((r) => setImmediate(r));
  assert.equal(given.length, 6, "a title after the close goes nowhere");
});

test("what the model reads of the input is bounded, and one long text does not push out the others", () => {
  const read = titleInput({ diff: "x".repeat(50_000), pr: 42 });
  assert.ok(read.length < 1_600 && read.includes('"pr":42'));
  const many = titleInput(Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`k${i}`, "y".repeat(900)])));
  assert.equal(many.length, 6_001);
});
