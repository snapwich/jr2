// Stub-Harness wire tests: the REAL wire-backed port (`createHarnessAgentRunClient`) talks
// to the stub over a real socket — proving "an endpoint is just a URL" (ADR-0011): the same
// single Agent-actor code path admits, receives a durable admission, parks in settle while the
// stub is silent, and reads the Settlement that the stub puts on its stream at a sweep, with its
// Usage (ADR-0087). (A socket test — the stub IS wire.)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createHarnessAgentRunClient,
  createHarnessClient,
  harnessAgentRunPort,
  SettlementFault,
} from "../../src/turns/harness-client.ts";
import { startStubHarness } from "../../src/turns/stub-harness.ts";
import type { AgentAdmission, AgentRunPort } from "../../src/turns/actor.ts";
import type { Settlement } from "@jr2/agent-protocol/wire";

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

/** The definition the Machine's slot carries (ADR-0049): it rides every admission, and the stub
 * records it — the only place a socket-level test can see that it left this host. */
const coder = { model: "anthropic/claude-x", instructions: "be the coder" };

/** The Usage of a Submission that no model answered: the stub's default. */
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

/** A scripted Usage, split by model as the Harness splits it. */
const SCRIPTED = {
  input: 100,
  output: 10,
  cacheRead: 5,
  cacheWrite: 2,
  cost: 0.00045,
  byModel: { "stub/model": { input: 100, output: 10, cacheRead: 5, cacheWrite: 2, cost: 0.00045 } },
};

/** The Settlement that `settle` reads off the stream. A swept Submission settles `ended` or
 * `aborted`, which `settle` rejects with, the Settlement on the fault. */
async function settlementOf(port: AgentRunPort, admission: AgentAdmission, signal?: AbortSignal): Promise<Settlement> {
  try {
    const settlement = await port.settle(admission, signal ? { signal } : undefined);
    if (!settlement) throw new Error("the wire port settled with no Settlement");
    return settlement;
  } catch (err) {
    if (err instanceof SettlementFault && err.settlement) return err.settlement;
    throw err;
  }
}

test("the stub records the Frame's cwd off the wire — the Turn's directory left this host (ADR-0057)", async () => {
  // The only socket-level place the Frame can be seen: a mechanics-tier test asserts which
  // directory a state gave a Turn exactly as it asserts the prompt (ADR-0057).
  const stub = await startStubHarness({ longPollMs: 50 });
  try {
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });
    await port.admit(
      {
        agentName: "coder",
        instanceId: "iid-1",
        endpoint: stub.url,
        prompt: "hello",
        cwd: "/work/target/feature",
        tools: [],
      },
      { definition: coder, slot: "root/coder" },
    );
    assert.deepEqual(stub.admissions, [
      { agentName: "coder", instanceId: "iid-1", message: "hello", cwd: "/work/target/feature", definition: coder },
    ]);
  } finally {
    await stub.close();
  }
});

test("the stub records an admission's notices off the wire (ADR-0062)", async () => {
  const stub = await startStubHarness({ longPollMs: 50 });
  try {
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });
    const notices = [{ kind: "conversation-new" as const, scope: "conversation" as const, reason: "a fault" }];
    const turn = { agentName: "coder", instanceId: "iid-1", endpoint: stub.url, prompt: "hello", tools: [] };
    await port.admit(turn, { definition: coder, slot: "root/coder", notices });
    await port.admit(turn, { definition: coder, slot: "root/coder" });
    assert.deepEqual(
      stub.admissions.map((a) => a.notices),
      [notices, undefined],
    );
  } finally {
    await stub.close();
  }
});

test("the real wire port admits against the stub, gets its admission, and parks in settle", async () => {
  const stub = await startStubHarness({ longPollMs: 200 });
  try {
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });

    // Admission reaches the stub (prompt and identity intact) and answers the durable handle —
    // persistable immediately (the ledger's write happens before settlement — ADR-0016).
    const admission = await port.admit(
      { agentName: "coder", instanceId: "iid-9", endpoint: stub.url, prompt: "hello", tools: [] },
      { definition: coder, slot: "root/coder" },
    );
    assert.deepEqual(stub.admissions, [
      { agentName: "coder", instanceId: "iid-9", message: "hello", definition: coder },
    ]);
    assert.equal(admission.offset, "0");
    assert.ok(admission.streamUrl.includes("/agents/coder/iid-9"));
    assert.ok(admission.submissionId);

    // The stub never acts: until a sweep the stream stays empty, so the run parks across MULTIPLE long-poll
    // cycles (longPollMs 200, watched for 500) instead of settling — wait must keep polling,
    // never resolve an answerless stream.
    const controller = new AbortController();
    let settled = false;
    const settleP = port
      .settle(admission, { signal: controller.signal })
      .then(() => (settled = true))
      .catch(() => {});
    await tick(500);
    assert.equal(settled, false, "the run must stay parked against the silent stub");

    controller.abort(); // local abandon — exactly what actor stop does
    await settleP;
  } finally {
    await stub.close();
  }
});

test("abort ends every unsettled submission for the instance, its cause decides the running one's outcome, and history says so (ADR-0024)", async () => {
  const stub = await startStubHarness();
  try {
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });
    const input = { agentName: "coder", instanceId: "iid-9", endpoint: stub.url, prompt: "go", tools: [] };
    const first = await port.admit(input, { definition: coder, slot: "root/coder" });
    // A second submission on the same instance — what `continue: true` produces, and what
    // flue queues rather than rejects. An abort ends the running one AND everything behind it.
    const queued = await port.admit(input, { definition: coder, slot: "root/coder" });

    await port.abort("coder", "iid-9");

    const history = (await (await fetch(`${stub.url}/agents/coder/iid-9?view=history`)).json()) as {
      settlements: Array<{ submissionId: string; outcome: string }>;
    };
    assert.deepEqual(history.settlements, [
      { submissionId: first.submissionId, outcome: "aborted", error: { type: "submission_aborted" }, usage: ZERO },
      { submissionId: queued.submissionId, outcome: "aborted", error: { type: "submission_aborted" }, usage: ZERO },
    ]);

    // A sweep whose cause is the Turn's own pick: the running Submission settles `ended`, as the
    // real Harness settles it; what is queued behind it never ran, so it settles `aborted`.
    const ended = await port.admit({ ...input, instanceId: "iid-10" }, { definition: coder, slot: "root/coder" });
    const behind = await port.admit({ ...input, instanceId: "iid-10" }, { definition: coder, slot: "root/coder" });
    await port.abort("coder", "iid-10", { cause: "pick", submissionId: ended.submissionId });
    const picked = (await (await fetch(`${stub.url}/agents/coder/iid-10?view=history`)).json()) as {
      settlements: Array<{ submissionId: string; outcome: string }>;
    };
    assert.deepEqual(picked.settlements, [
      { submissionId: ended.submissionId, outcome: "ended", usage: ZERO },
      { submissionId: behind.submissionId, outcome: "aborted", error: { type: "submission_aborted" }, usage: ZERO },
    ]);

    // The cause names another Submission than the running one: it is not about this one, `aborted`.
    const other = await port.admit({ ...input, instanceId: "iid-11" }, { definition: coder, slot: "root/coder" });
    await port.abort("coder", "iid-11", { cause: "pick", submissionId: "stub-elsewhere" });
    const elsewhere = (await (await fetch(`${stub.url}/agents/coder/iid-11?view=history`)).json()) as {
      settlements: Array<{ submissionId: string; outcome: string }>;
    };
    assert.deepEqual(elsewhere.settlements, [
      { submissionId: other.submissionId, outcome: "aborted", error: { type: "submission_aborted" }, usage: ZERO },
    ]);

    // Aborting an idle instance is not an error — it is `{ aborted: false }`, nothing to end.
    const again = (await (await fetch(`${stub.url}/agents/coder/iid-9/abort`, { method: "POST" })).json()) as {
      aborted: boolean;
    };
    assert.equal(again.aborted, false);
  } finally {
    await stub.close();
  }
});

test("unknown routes 404 (only the agents surface is stubbed)", async () => {
  const stub = await startStubHarness();
  try {
    const res = await fetch(`${stub.url}/nope`);
    assert.equal(res.status, 404);
  } finally {
    await stub.close();
  }
});

test("the stub answers the pod's memory kills with an empty list, so a Turn it admits logs no failed read (ADR-0062)", async () => {
  const stub = await startStubHarness({ longPollMs: 50 });
  try {
    const lines: string[] = [];
    const port = harnessAgentRunPort(createHarnessClient({ baseUrl: stub.url, log: (line) => lines.push(line) }));
    assert.deepEqual(await port.memoryKills(), []);
    assert.deepEqual(lines, []);
  } finally {
    await stub.close();
  }
});

test("a sweep puts the Settlement on the stream: the real client reads it with the scripted Usage, and history has the same Usage (ADR-0024, ADR-0087)", async () => {
  const stub = await startStubHarness({ usage: SCRIPTED });
  try {
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });
    const input = { agentName: "coder", instanceId: "iid-1", endpoint: stub.url, prompt: "go", tools: [] };
    const admission = await port.admit(input, { definition: coder, slot: "root/coder" });

    // A reader that waits from before the sweep: its parked long-poll is woken by the chunk.
    const parked = settlementOf(port, admission);
    await tick();
    await port.abort("coder", "iid-1", { cause: "pick", submissionId: admission.submissionId });
    assert.deepEqual(await parked, { submissionId: admission.submissionId, outcome: "ended", usage: SCRIPTED });

    // A reader that starts after the sweep, at the admission's offset (an actor attached again
    // after a restore): it reads the same chunk again.
    assert.deepEqual(await settlementOf(port, admission), {
      submissionId: admission.submissionId,
      outcome: "ended",
      usage: SCRIPTED,
    });

    const history = (await (await fetch(`${stub.url}/agents/coder/iid-1?view=history`)).json()) as {
      settlements: unknown[];
    };
    assert.deepEqual(history.settlements, [
      { submissionId: admission.submissionId, outcome: "ended", usage: SCRIPTED },
    ]);

    // The chunk on the stream has the envelope of the real Harness's chunk.
    const res = await fetch(`${stub.url}/agents/coder/iid-1?offset=0&view=updates`);
    assert.equal(res.headers.get("stream-next-offset"), "1");
    assert.equal(res.headers.get("stream-up-to-date"), "true");
    assert.deepEqual(await res.json(), [
      {
        type: "submission-settled",
        conversationId: "iid-1",
        position: { batch: 0, index: 0 },
        submissionId: admission.submissionId,
        outcome: "ended",
        usage: SCRIPTED,
      },
    ]);
  } finally {
    await stub.close();
  }
});

test("only the running Submission gets the scripted Usage: one queued behind it never ran, so it settles with zeros", async () => {
  const stub = await startStubHarness({ longPollMs: 50 });
  try {
    stub.settleWith({ usage: SCRIPTED });
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });
    const input = { agentName: "coder", instanceId: "iid-2", endpoint: stub.url, prompt: "go", tools: [] };
    const running = await port.admit(input, { definition: coder, slot: "root/coder" });
    const queued = await port.admit(input, { definition: coder, slot: "root/coder" });
    assert.equal(queued.offset, "0", "nothing settled before the second admission");
    await port.abort("coder", "iid-2");
    assert.deepEqual(await settlementOf(port, running), {
      submissionId: running.submissionId,
      outcome: "aborted",
      error: { type: "submission_aborted" },
      usage: SCRIPTED,
    });
    assert.deepEqual(await settlementOf(port, queued), {
      submissionId: queued.submissionId,
      outcome: "aborted",
      error: { type: "submission_aborted" },
      usage: ZERO,
    });
  } finally {
    await stub.close();
  }
});

test("a second Submission after a sweep is admitted after the first one's chunk, and its reader takes only its own Settlement", async () => {
  const stub = await startStubHarness({ longPollMs: 50 });
  try {
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });
    const input = { agentName: "coder", instanceId: "iid-3", endpoint: stub.url, prompt: "go", tools: [] };
    const first = await port.admit(input, { definition: coder, slot: "root/coder" });
    await port.abort("coder", "iid-3");

    // The script changes between the Submissions: each sweep takes the script of its own time.
    stub.settleWith({ usage: SCRIPTED });
    const second = await port.admit(input, { definition: coder, slot: "root/coder" });
    assert.equal(second.offset, "1", "the second admission starts after the first one's chunk");

    // Until its own sweep, the second Submission's reader parks: the first one's chunk is before its offset.
    const controller = new AbortController();
    let settled = false;
    const parked = settlementOf(port, second, controller.signal).then((s) => ((settled = true), s));
    await tick(150);
    assert.equal(settled, false);
    await port.abort("coder", "iid-3");
    assert.deepEqual(await parked, {
      submissionId: second.submissionId,
      outcome: "aborted",
      error: { type: "submission_aborted" },
      usage: SCRIPTED,
    });

    // A reader of the first Submission at its own offset skips the second one's chunk.
    assert.deepEqual(await settlementOf(port, first), {
      submissionId: first.submissionId,
      outcome: "aborted",
      error: { type: "submission_aborted" },
      usage: ZERO,
    });
  } finally {
    await stub.close();
  }
});

test("with a settle delay the abort answers at once, and the Settlement comes on the stream and in history after the delay", async () => {
  const stub = await startStubHarness({ longPollMs: 50 });
  try {
    stub.settleWith({ usage: SCRIPTED, settleDelayMs: 300 });
    const port = createHarnessAgentRunClient({ baseUrl: stub.url });
    const input = { agentName: "coder", instanceId: "iid-4", endpoint: stub.url, prompt: "go", tools: [] };
    const admission = await port.admit(input, { definition: coder, slot: "root/coder" });
    const started = Date.now();
    await port.abort("coder", "iid-4");
    const historyNow = (await (await fetch(`${stub.url}/agents/coder/iid-4?view=history`)).json()) as {
      settlements: unknown[];
    };
    assert.deepEqual(historyNow.settlements, [], "nothing settled before the delay");

    const settlement = await settlementOf(port, admission);
    assert.ok(Date.now() - started >= 250, "the Settlement came after the delay");
    assert.deepEqual(settlement.usage, SCRIPTED);
    const historyAfter = (await (await fetch(`${stub.url}/agents/coder/iid-4?view=history`)).json()) as {
      settlements: Array<{ usage: unknown }>;
    };
    assert.deepEqual(
      historyAfter.settlements.map((s) => s.usage),
      [SCRIPTED],
    );

    // A script with no fields goes back to the defaults: zeros, no delay.
    stub.settleWith({});
    const next = await port.admit(input, { definition: coder, slot: "root/coder" });
    await port.abort("coder", "iid-4");
    assert.deepEqual((await settlementOf(port, next)).usage, ZERO);
  } finally {
    await stub.close();
  }
});

test("close() clears a Settlement that waits for its delay", async () => {
  const stub = await startStubHarness({ settleDelayMs: 60_000 });
  const port = createHarnessAgentRunClient({ baseUrl: stub.url });
  await port.admit(
    { agentName: "coder", instanceId: "iid-5", endpoint: stub.url, prompt: "go", tools: [] },
    { definition: coder, slot: "root/coder" },
  );
  await port.abort("coder", "iid-5");
  await stub.close(); // the test ends: no timer of 60 s holds the process
});
