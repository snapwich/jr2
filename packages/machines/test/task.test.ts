// Mechanics assertions for `task` (ADR-0054), driven through a REAL RunHost against the kit's
// public seams only — a mock AgentRunPort behind the Machine's own `coder` slot and a fake
// SandboxPort — so the door, the walk's view of the Open parts, each Turn's Frame (ADR-0057), the
// continued conversation's identity across a Gate round trip, and the two settlements are
// exercised the way a run experiences them, socket-free. No cluster, no Harness, no wire.
//
// This is the DEFAULT-GATE half of the Machine's cover. It does not stand in for the `@kind`
// scenario (ADR-0054's first Consequence): the only proof a shipped Machine works in jr2 is the
// stock Harness driving it in a real Sandbox, and that tier is where the Turn loop actually runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPromise, type AnyStateMachine } from "xstate";
import {
  agentActorWith,
  asMachine,
  customize,
  isAgent,
  inputSchemaOf,
  partsOf,
  pool,
  requireBoundAgent,
  RunHost,
  source,
  SqliteSnapshotStore,
  type AgentAdmission,
  type AgentAdmitOptions,
  type AgentDefinition,
  type AgentRunInput,
  type AgentRunPort,
  type MemoryKill,
  type ProvisionedRepo,
  type SandboxPort,
  type WorkflowDef,
} from "@jr2/orchestrator/internal";
import { task } from "../src/task.ts";

const REPO = "https://github.com/acme/app.git";
const MODEL = "anthropic/claude-sonnet-4-6";
const PROMPT = "Add a --json flag to the status command";

/** The consumer line, once (ADR-0054): both Open parts bound, exactly as a `workflows/` file
 * would write it. Everything below runs against the Machine this produces, because an unbound
 * `task` is a Machine no run may start — which is the point of it being Open. */
const bound = customize(task, { repos: { target: { url: REPO } }, agents: { coder: { model: MODEL } } });

/** A hand-driven AgentRunPort: records admissions, holds every settlement open until the test
 * ends the turn (a delivered pick) or fails it by hand (the fault path), resolves aborts. */
class MockPort implements AgentRunPort {
  admits: AgentRunInput[] = [];
  /** The definition each admission carried (ADR-0049) — the Machine's, not the persisted input's. */
  definitions: AgentDefinition[] = [];
  private seq = 0;
  private readonly settles = new Map<string, (err: unknown) => void>();
  /** The Submissions that a sweep (`abort`) settled, the conversation of each admitted
   * Submission, and the open reads of each swept Submission's Settlement that the actor makes after
   * its stop (ADR-0087). A sweep settles each Submission of its conversation, whatever its cause, as
   * a real Harness does, so each such read resolves with no Settlement. */
  private readonly sweptIds = new Set<string>();
  private readonly conversationOf = new Map<string, string>();
  private readonly sweptReads = new Map<string, Array<() => void>>();

  admit(input: AgentRunInput, opts: AgentAdmitOptions): Promise<AgentAdmission> {
    this.admits.push(input);
    this.definitions.push(opts.definition);
    const n = ++this.seq;
    this.conversationOf.set(`s-${n}`, input.instanceId);
    return Promise.resolve({ streamUrl: `http://mock/${input.instanceId}`, offset: `o-${n}`, submissionId: `s-${n}` });
  }
  settle(
    admission: AgentAdmission,
    opts?: { signal?: AbortSignal; onMemoryLimit?: (kill: never) => void },
  ): Promise<void> {
    const id = admission.submissionId;
    // Only the read of a swept Submission's Settlement has no guard-kill listener.
    if (opts?.onMemoryLimit === undefined) {
      if (this.sweptIds.has(id)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        this.sweptReads.set(id, [...(this.sweptReads.get(id) ?? []), resolve]);
        opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
      });
    }
    return new Promise((_resolve, reject) => this.settles.set(id, reject));
  }
  abort(_agentName: string, instanceId: string): Promise<void> {
    for (const [id, conversation] of this.conversationOf) {
      if (conversation !== instanceId) continue;
      this.sweptIds.add(id);
      for (const resolve of this.sweptReads.get(id) ?? []) resolve();
      this.sweptReads.delete(id);
    }
    return Promise.resolve();
  }
  holds(): Promise<boolean> {
    return Promise.resolve(true);
  }
  memoryKills(): Promise<never[]> {
    return Promise.resolve([]);
  }
  /** Settle the nth (0-based) admission FAILED — an infra fault after the turn's own retries, which
   * the actor absorbs into the one terminal `agent.fault` (ADR-0016/0027). */
  fail(nth: number, reason: string): void {
    const reject = this.settles.get(`s-${nth + 1}`);
    assert.ok(reject, `admission ${nth} was never settled-followed`);
    reject(new Error(reason));
  }
}

/** The Sandbox seam, faked: deterministic endpoint, each slot's folder, and its base. */
class FakeSandbox implements SandboxPort {
  destroyed: string[] = [];
  /** The Repo Slots each provision resolved (ADR-0051) — proof the consumer's binding arrived. */
  provisioned: ProvisionedRepo[][] = [];
  readonly leaseIntervalMs = 60_000;
  async place(req: { repos: ProvisionedRepo[] }): Promise<void> {
    this.provisioned.push(req.repos);
  }
  async provision(): Promise<{ endpoint: string }> {
    return { endpoint: "http://sandbox.test" };
  }
  async attach(req: { repos: Array<{ slot: string }> }): Promise<{ repos: Record<string, string> }> {
    return { repos: Object.fromEntries(req.repos.map((r) => [r.slot, `/work/${r.slot}`])) };
  }
  /** What the watch says about the Sandbox (ADR-0021, ADR-0063). */
  present = true;
  /** The Sandboxes the watch reports gone by name, whatever `present` says. */
  lostNames: RegExp | undefined;
  async renew(): Promise<void> {}
  async releaseHold(): Promise<void> {}
  continuity(name: string, listener: (seen: { present: boolean }) => void): () => void {
    const lost = this.lostNames?.test(name) ?? false;
    queueMicrotask(() => listener({ present: this.present && !lost }));
    return () => {};
  }
  harnessRestarts(): () => void {
    return () => {};
  }
  async memoryFault(): Promise<MemoryKill | undefined> {
    return undefined;
  }
  async destroy(name: string): Promise<void> {
    this.destroyed.push(name);
  }
}

/** What the Machine asked a cut for. */
type Cut = { path: string; branch: string };

const ready = (input: Cut): Record<string, unknown> => ({
  outcome: "ready",
  slot: input.path.split("/")[2],
  ...input,
  head: "a".repeat(40),
  found: "none",
});

/**
 * The unit-test seam (ADR-0049): replace the `coder` SLOT with the same Agent over a mock port, and
 * the `cut` slot with a cut that records its input in `cuts` and gives `answer`'s output, `ready`
 * by default.
 * The definition is read back off the slot the bound Machine carries, so these tests run the
 * instructions and the model the package + the `customize` line actually produced — and they break
 * if either stops being what the Machine says it is.
 *
 * `provide()` through the wrapper reaches the body because `body` is a named slot (ADR-0049), and
 * the parts the wrapper carries — the door, the Repo Slots, the vocabulary — ride `machine.config`,
 * which `provide()` passes through unchanged (ADR-0011). So this is the SAME Machine, with one
 * slot's transport swapped.
 */
function wire(
  machine: AnyStateMachine,
  port: MockPort,
  endpoints: string[],
  cuts: Cut[] = [],
  answer: (input: Cut) => Record<string, unknown> = ready,
): AnyStateMachine {
  const substitute = (target: AnyStateMachine, actors: Record<string, unknown>): AnyStateMachine =>
    target.provide(actors as Parameters<AnyStateMachine["provide"]>[0]);
  const body = asMachine((machine.implementations.actors as Record<string, unknown>).body);
  assert.ok(body, "task is a workspace() wrapper over a named `body` slot");
  const logic = (body.implementations.actors as Record<string, unknown>).coder;
  assert.ok(isAgent(logic), "the body carries a `coder` Agent slot");
  // Through the same fence the actor uses (ADR-0054): a mock port cannot rescue an Open model, and
  // the refusal here would name the missing `customize` line rather than fail as a wire 400.
  const definition = requireBoundAgent("coder", logic.definition);
  return substitute(machine, {
    actors: {
      body: substitute(body, {
        actors: {
          coder: agentActorWith((endpoint) => {
            endpoints.push(endpoint);
            return port;
          }, definition),
          cut: fromPromise(async ({ input }: { input: Cut }) => {
            cuts.push(input);
            return answer(input);
          }),
        },
      }),
    },
  });
}

async function mkStore(): Promise<SqliteSnapshotStore> {
  const store = new SqliteSnapshotStore(":memory:");
  await store.init();
  return store;
}

async function waitFor(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 3000; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("waitFor: predicate never became true");
}

/** One run of the bound Machine over both fakes, started and waiting on its first Turn. */
async function startRun(input: Record<string, unknown>, machine: AnyStateMachine = bound) {
  const port = new MockPort();
  const endpoints: string[] = [];
  const cuts: Cut[] = [];
  const sandbox = new FakeSandbox();
  const host = new RunHost({ store: await mkStore(), sandbox });
  host.register({
    name: "task",
    machine: wire(machine, port, endpoints, cuts),
    provide: () => ({}),
  } satisfies WorkflowDef);
  const { runId, instanceId } = await host.start("task", input);
  await waitFor(() => port.admits.length === 1);
  return { port, endpoints, sandbox, cuts, host, runId, instanceId };
}

// --- The door (ADR-0033) -------------------------------------------------------------------------

test("the door demands a prompt and nothing else (ADR-0054)", () => {
  const door = inputSchemaOf(task);
  assert.ok(door, "task declares its run input on the workspace() that is its root");
  assert.equal(door.safeParse({}).success, false, "a run with no prompt is refused at the door");
  assert.equal(door.safeParse({ prompt: PROMPT }).success, true, "a prompt alone is a complete run request");
  // The branch and the two Dials are the escape hatches, never required (ADR-0018/0054).
  assert.equal(door.safeParse({ prompt: PROMPT, branch: "wip", model: "x/y", thinkingLevel: "high" }).success, true);
  assert.equal(door.safeParse({ prompt: PROMPT, thinkingLevel: "ludicrous" }).success, false);
});

// --- The Open parts, and the one line that binds them (ADR-0054) ---------------------------------

test("as shipped, the walk reports both parts Open; the consumer's customize closes both", () => {
  const shipped = partsOf([task]);
  assert.deepEqual(
    shipped.openSlots,
    [{ slot: undefined, path: [] }],
    "a package cannot know the repository — nor name the slots: the map is Open whole (ADR-0051)",
  );
  assert.deepEqual(
    shipped.openAgents.map((o) => o.slot),
    ["coder"],
    "a package cannot pay for the model",
  );
  // The path is the `customize()` route from the registered root: empty, because the root IS the
  // workspace() and jr2's wrappers are transparent — so the fix line names no `actors` nesting.
  assert.deepEqual(shipped.openSlots[0]!.path, []);
  assert.deepEqual(shipped.openAgents[0]!.path, []);
  // The Agent is still CARRIED while Open — the converge has to see it to refuse it by name.
  assert.deepEqual(
    shipped.agents.map((a) => a.name),
    ["coder"],
  );

  const consumed = partsOf([bound]);
  assert.deepEqual(consumed.openSlots, [], "the Repo Slots are named and bound");
  assert.deepEqual(consumed.openAgents, [], "the model is bound");
  assert.deepEqual(
    consumed.repos.map((r) => r.url),
    [REPO],
  );
  assert.equal(consumed.agents[0]!.definition.model, MODEL);
  // Binding leaves identity alone: the package wrote the instructions, the consumer wrote the model.
  assert.match(String(consumed.agents[0]!.definition.instructions), /`finish` exactly once/);
});

// --- The loop (ADR-0054) -------------------------------------------------------------------------

test("working → finish parks at the review Gate, with the branch and Worktree a human needs", async () => {
  const { port, endpoints, sandbox, cuts, host, runId, instanceId } = await startRun({ prompt: PROMPT });

  // The first Turn: framed with the task and the geography, on the Workspace's own Harness
  // (ambient resolution — the coder writes, so its Turn lands in the pod, ADR-0031).
  const first = port.admits[0]!;
  assert.equal(first.agentName, "coder");
  assert.deepEqual(endpoints, ["http://sandbox.test"]);
  assert.deepEqual(first.tools, ["finish"], "the Menu derives from this state's agent transitions");
  assert.match(first.prompt ?? "", new RegExp(PROMPT));
  assert.match(first.prompt ?? "", /Work in \/work\/target\/task, on branch jr2\/task-/);
  // The other half of the Frame (ADR-0057): the Working tools are rooted in the worktree, so the
  // prompt's geography and the tools' relative paths cannot disagree.
  assert.equal(first.cwd, "/work/target/task");
  assert.equal(port.definitions[0]!.model, MODEL, "the admission carries the Machine's bound definition");

  // The default branch is the run's own id (ADR-0054), so two concurrent runs never collide. The
  // folder is a constant word: a branch does not become a folder tree (ADR-0075).
  assert.deepEqual(cuts, [{ path: "/work/target/task", branch: `jr2/task-${instanceId}` }]);
  assert.deepEqual(sandbox.provisioned[0], [{ slot: "target", url: REPO, perRun: false }]);

  host.sendToAgent(first.instanceId, { type: "finish", summary: "added the flag; tests green" });
  await waitFor(() => host.gates(runId).length === 1);

  const gate = host.gates(runId)[0]!;
  assert.match(gate.gate, /review$/, "the Gate id derives from the state key — fan-out-safe");
  assert.deepEqual(gate.accepts.map((d) => d.name).sort(), ["approve", "request_changes"]);
  assert.deepEqual(gate.meta, {
    summary: "added the flag; tests green",
    branch: `jr2/task-${instanceId}`,
    worktree: "/work/target/task",
  });
  assert.equal(sandbox.destroyed.length, 0, "parking IS retention: the Sandbox is alive to exec into");
});

test("more than one slot: the first the consumer wrote is the one the coder edits, the rest are framed as reading material", async () => {
  // The map is the consumer's whole (ADR-0051): `task` names no slot, so a consumer who wants the
  // coder to read a second checkout writes a second key. The kit hands the body the slots in the
  // order they were written and reads nothing into it; "the first is the one the coder edits" is
  // THIS Machine's convention, and the body tells the coder where the rest are. No second
  // Machine, no second file.
  const LIB = "https://github.com/acme/lib.git";
  const twoRepo = customize(task, {
    repos: { target: { url: REPO }, reference: { url: LIB, ref: "v3" } },
    agents: { coder: { model: MODEL } },
  });
  const { port, sandbox } = await startRun({ prompt: PROMPT, branch: "wip" }, twoRepo);
  assert.deepEqual(sandbox.provisioned[0], [
    { slot: "target", url: REPO, perRun: false },
    { slot: "reference", url: LIB, ref: "v3", perRun: false },
  ]);
  const prompt = port.admits[0]!.prompt ?? "";
  assert.match(prompt, /Work in \/work\/target\/task, on branch wip/);
  assert.match(prompt, /Also checked out beside it, for you to read:\n- reference: \/work\/reference\/default/);
  assert.doesNotMatch(prompt, /- target:/, "the coder's own worktree is not listed twice");
  // The convention is ORDER, not a name: swap the keys and the coder edits the other checkout.
  const swapped = customize(task, {
    repos: { reference: { url: LIB, ref: "v3" }, target: { url: REPO } },
    agents: { coder: { model: MODEL } },
  });
  const flipped = (await startRun({ prompt: PROMPT, branch: "wip" }, swapped)).port.admits[0]!.prompt ?? "";
  assert.match(flipped, /Work in \/work\/reference\/task, on branch wip/);
  assert.match(flipped, /for you to read:\n- target: \/work\/target\/default/);
  // One slot: nothing beside it, so nothing is said about it.
  const one = await startRun({ prompt: PROMPT, branch: "wip" });
  assert.doesNotMatch(one.port.admits[0]!.prompt ?? "", /Also checked out/);
});

test("with more than one slot bound, the Turn's cwd is the FIRST slot's worktree (ADR-0057)", async () => {
  // `task` always states its `cwd`, because "the first slot is the one the coder edits" is this
  // Machine's convention and a convention is stated, not defaulted (ADR-0051/0057). So the
  // refusal that an absent `cwd` earns never fires here, and the coder's tools are rooted where
  // its prompt says to work.
  const LIB = "https://github.com/acme/lib.git";
  const twoRepo = customize(task, {
    repos: { target: { url: REPO }, reference: { url: LIB } },
    agents: { coder: { model: MODEL } },
  });
  const { port, cuts } = await startRun({ prompt: PROMPT, branch: "wip" }, twoRepo);
  const first = port.admits[0]!;
  assert.equal(first.cwd, "/work/target/task", "the first slot the consumer wrote, not the second");
  assert.match(first.prompt ?? "", /Work in \/work\/target\/task/, "the prompt says the same directory");
  assert.deepEqual(cuts, [{ path: "/work/target/task", branch: "wip" }], "the slot that is only read needs no cut");
});

test("request_changes continues the SAME conversation, and approve ends the run and the Sandbox", async () => {
  const { port, sandbox, host, runId } = await startRun({ prompt: PROMPT, branch: "feat/json-flag" });
  const conversation = port.admits[0]!.instanceId;
  // `continue: true` is the whole surface (ADR-0057): the id is STRUCTURAL —
  // `<runId>/<machine actor path>/<agent>`, the body being the wrapper's `body` slot — so the
  // Machine names no conversation and two Pool children of `task` could never meet.
  assert.equal(conversation, `${runId}/body/coder`);
  assert.equal(port.admits[0]!.continuation, true, "a continued conversation opts out of the ADR-0035 reroll");

  host.sendToAgent(conversation, { type: "finish", summary: "done" });
  await waitFor(() => host.gates(runId).length === 1);
  host.sendToGate(runId, host.gates(runId)[0]!.gate, { type: "request_changes", notes: "rename the flag to --format" });
  await waitFor(() => port.admits.length === 2);

  // One human steering one Agent wants the Agent to remember what it did (ADR-0054): same
  // conversation, so the next Turn is the notes alone — the task is already in its context.
  const second = port.admits[1]!;
  assert.equal(second.instanceId, conversation, "the same conversation, across the Gate round trip");
  assert.match(second.prompt ?? "", /rename the flag to --format/);
  assert.doesNotMatch(second.prompt ?? "", new RegExp(PROMPT), "the coder is not re-briefed on what it already knows");

  host.sendToAgent(conversation, { type: "finish", summary: "renamed" });
  await waitFor(() => host.gates(runId).length === 1);
  host.sendToGate(runId, host.gates(runId)[0]!.gate, { type: "approve" });
  await waitFor(() => host.status(runId) === undefined);

  assert.equal(sandbox.destroyed.length, 1, "reaching a final state is what tears the Workspace down");
  const final = await host.read(runId);
  assert.equal(final?.status, "done");
  const ctx = final?.context as { output?: unknown };
  assert.deepEqual(ctx.output, { branch: "feat/json-flag" });
});

test("a terminal agent.fault parks at the same Gate, and the NEXT Turn is a fresh conversation", async () => {
  const { port, host, runId } = await startRun({ prompt: PROMPT, branch: "wip" });
  assert.equal(port.admits[0]!.instanceId, `${runId}/body/coder`);

  // jr2 has already retried, nudged and rerolled (ADR-0016/0027/0035); this is the one terminal
  // telemetry, and the Machine routes it to the human rather than swallowing it.
  port.fail(0, "submission settled failed: provider unavailable");
  await waitFor(() => host.gates(runId).length === 1);
  const gate = host.gates(runId)[0]!;
  assert.deepEqual(gate.meta, {
    reason: "submission settled failed: provider unavailable",
    branch: "wip",
    worktree: "/work/target/task",
  });

  host.sendToGate(runId, gate.gate, { type: "request_changes", notes: "try again, smaller steps" });
  await waitFor(() => port.admits.length === 2);

  // The conversation is GONE — ADR-0035 rerolls a runaway and then faults, so continuing it would
  // address a dead one. jr2 burns it: the terminal fault bumps the conversation's epoch in the
  // ledger, and the next `continue` mints `<id>/<epoch>` — a virgin conversation the Machine
  // neither counts nor names (ADR-0057)…
  const second = port.admits[1]!;
  assert.equal(second.instanceId, `${runId}/body/coder/1`);
  assert.equal(second.continuation, true, "still a continuation — of the conversation jr2 minted fresh");
  // …and a virgin conversation holds nothing, so this Turn is framed from scratch: the task, the
  // geography, and the human's notes. That re-briefing is prompt policy, which is why `turns`
  // stays and resets here.
  assert.match(second.prompt ?? "", new RegExp(PROMPT));
  assert.match(second.prompt ?? "", /Work in \/work\/target\/task/);
  assert.match(second.prompt ?? "", /try again, smaller steps/);
});

test("a memory kill's reason reaches the retry Turn; another fault's does not (ADR-0061)", async () => {
  // The kit's Machines pass a memory kill into their retry Turn as the example for authors: without
  // it, the re-briefed coder repeats the same work at the same size and dies the same way.
  const oom =
    "memory limit (OOMKilled, limit 2Gi): the Workspace's processes passed the sandbox container's memory limit. Use fewer workers, or give the Workspace a larger Size (ADR-0060, ADR-0061).";
  const { port, host, runId } = await startRun({ prompt: PROMPT, branch: "wip" });
  port.fail(0, `${oom}\n  conversation lost`);
  await waitFor(() => host.gates(runId).length === 1);
  const gate = host.gates(runId)[0]!;
  host.sendToGate(runId, gate.gate, { type: "request_changes", notes: "retry" });
  await waitFor(() => port.admits.length === 2);
  const retry = port.admits[1]!.prompt ?? "";
  assert.match(retry, new RegExp(PROMPT), "still the whole re-brief");
  assert.ok(retry.includes(`The last attempt ended: ${oom}`), retry);
  assert.ok(!retry.includes("conversation lost"), "the named line, not the transport's words");

  const other = await startRun({ prompt: PROMPT, branch: "wip" });
  other.port.fail(0, "submission settled failed: provider unavailable");
  await waitFor(() => other.host.gates(other.runId).length === 1);
  other.host.sendToGate(other.runId, other.host.gates(other.runId)[0]!.gate, { type: "request_changes", notes: "x" });
  await waitFor(() => other.port.admits.length === 2);
  assert.ok(!(other.port.admits[1]!.prompt ?? "").includes("The last attempt ended"), "not the coder's to act on");
});

test("the door's Dials reach the Turn, and never touch the Agent's identity (ADR-0018)", async () => {
  const { port } = await startRun({ prompt: PROMPT, model: "openai/gpt-5", thinkingLevel: "xhigh" });
  const first = port.admits[0]!;
  assert.equal(first.model, "openai/gpt-5", "the per-run override rides the Turn");
  assert.equal(first.thinkingLevel, "xhigh");
  // The DEFINITION is untouched: `jr2 up` preflights the bound model, and the door overrides it for
  // this one run's Turns only (ADR-0054's escape hatch).
  assert.equal(port.definitions[0]!.model, MODEL);
});

for (const [outcome, reason] of [
  ["refused", 'branch "main" is on /work/target/default: read it there'],
  ["unknown", "the cut did not end"],
] as const) {
  test(`a cut that settles ${outcome} ends the run failed, and no Turn is admitted (ADR-0075)`, async () => {
    const port = new MockPort();
    const cuts: Cut[] = [];
    const sandbox = new FakeSandbox();
    const host = new RunHost({ store: await mkStore(), sandbox });
    host.register({
      name: "task",
      machine: wire(bound, port, [], cuts, () => ({ outcome, reason })),
      provide: () => ({}),
    } satisfies WorkflowDef);

    // `main` passes the door, because `branchName` takes it. Only the cut can see what `default/` holds.
    const { runId } = await host.start("task", { prompt: PROMPT, branch: "main" });
    await waitFor(() => host.status(runId) === undefined);
    const final = await host.read(runId);
    assert.equal(final?.status, "failed");
    assert.deepEqual(final?.output, { reason: "task: the Worktree was not cut" });
    assert.deepEqual(cuts, [{ path: "/work/target/task", branch: "main" }]);
    assert.equal(port.admits.length, 0, "the coder got no Turn");
    assert.equal(sandbox.destroyed.length, 1);
  });
}

test("a lost Workspace fails the run rather than resuming into an empty pod (ADR-0021, ADR-0073)", async () => {
  const port = new MockPort();
  const sandbox = new FakeSandbox();
  // Continuity broken: the CR is gone, so the watch's first word reports it and the body decides.
  sandbox.present = false;
  const host = new RunHost({ store: await mkStore(), sandbox });
  host.register({ name: "task", machine: wire(bound, port, []), provide: () => ({}) } satisfies WorkflowDef);

  const { runId } = await host.start("task", { prompt: PROMPT, branch: "wip" });
  await waitFor(() => host.status(runId) === undefined);
  const final = await host.read(runId);
  // A Failure, not `done`: the run's output is the Failure's payload, and `fault` stays empty.
  assert.equal(final?.status, "failed");
  assert.equal(final?.fault, undefined);
  assert.deepEqual(final?.output, {
    reason: "the Workspace was lost",
    detail: { lost: "the Sandbox is gone, with every commit that was not pushed" },
  });
  // The wrapper deletes the Sandbox before the Failure goes up (ADR-0073).
  assert.equal(sandbox.destroyed.length, 1);
});

test("in a Pool, a lost worker fails only its item: the other worker and its Sandbox stay (ADR-0017, ADR-0073)", async () => {
  const port = new MockPort();
  const sandbox = new FakeSandbox();
  sandbox.lostNames = /gone/;
  const items = [
    { id: "KEEP", branch: "keep" },
    { id: "GONE", branch: "gone" },
  ];
  const issues = source<{ id: string; branch: string }>({
    next: fromPromise(async ({ input }: { input: { active: string[]; settled: string[]; input: unknown } }) => {
      const item = items.find((i) => !input.active.includes(i.id)) ?? null;
      if (item) items.splice(items.indexOf(item), 1);
      return item;
    }),
  });
  const machine = pool(wire(bound, port, []), {
    source: issues,
    itemId: (i: { id: string }) => i.id,
    cap: 2,
    itemInput: (i: { branch: string }) => ({ prompt: PROMPT, branch: i.branch }),
  });
  const host = new RunHost({ store: await mkStore(), sandbox });
  host.register({ name: "pool", machine, provide: () => ({}) } satisfies WorkflowDef);
  const { runId } = await host.start("pool", {});

  // KEEP works and parks at its review Gate; GONE's Sandbox is lost and its `task` fails.
  await waitFor(() => port.admits.some((a) => a.instanceId.includes("KEEP")));
  host.sendToAgent(port.admits.find((a) => a.instanceId.includes("KEEP"))!.instanceId, {
    type: "finish",
    summary: "done",
  });
  await waitFor(() => host.gates(runId).length === 1 && sandbox.destroyed.length === 1);

  // The Pool caught the Failure: the run is still live, and only GONE's Sandbox is deleted.
  assert.ok(host.status(runId), "one failed item does not end the Pool run");
  assert.equal(sandbox.destroyed.length, 1, "parking is retention for the sibling: its Sandbox stays");
  assert.match(sandbox.destroyed[0]!, /gone/);

  host.sendToGate(runId, host.gates(runId)[0]!.gate, { type: "approve" });
  await waitFor(() => host.status(runId) === undefined);
  const final = await host.read(runId);
  // Drained with one failure, the Pool fails the run by default (ADR-0017): the sibling finished
  // first, and the Failure lists both items.
  assert.equal(final?.status, "failed");
  assert.deepEqual(final?.output, {
    reason: "1 of 2 items failed",
    detail: {
      status: "drained",
      items: { KEEP: { branch: "keep" } },
      failures: {
        GONE: {
          reason: "the Workspace was lost",
          detail: { lost: "the Sandbox is gone, with every commit that was not pushed" },
        },
      },
    },
  });
  assert.equal(sandbox.destroyed.length, 2);
});
