// The traces of an Instance (ADR-0087): the exporter and the span builder at the boot and at each
// publish, the close that sends what waits, `jr2_dropped_spans` at the scrape, the exemplar's trace
// id only while spans are sent, and the kept entries of each conversation on the tap.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startInstance } from "../../src/server/instance.ts";
import { SqliteSnapshotStore } from "../../src/runs/snapshot-store.ts";
import { ConversationStore } from "../../src/runs/conversations.ts";
import { KIT_VERSION } from "../../src/config/config.ts";
import { traceIdOf } from "../../src/telemetry/trace.ts";
import type { Tap, TapEvent } from "../../src/turns/tap.ts";
import { admitTree, publishTree, scratchInstance } from "../_assembly.ts";

const KEY = Buffer.alloc(32, 3);

/** A Machine that ends at its start. */
function endsSrc(id: string): string {
  return (
    `import { setup } from ${JSON.stringify(import.meta.resolve("xstate"))};\n` +
    `export const machine = setup({}).createMachine({ id: ${JSON.stringify(id)}, initial: "a", states: { a: { type: "final" } } });\n`
  );
}

const config = (endpoint?: string) =>
  endpoint === undefined
    ? "export default {};\n"
    : `export default { traces: { endpoint: ${JSON.stringify(endpoint)} } };\n`;

type Posted = { url: string; body: { resourceSpans: Array<Record<string, any>> } };

/** A fetch that keeps each POST and answers 200. */
function collector() {
  const posts: Posted[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status: 200 });
  }) as typeof globalThis.fetch;
  const spans = () =>
    posts.flatMap((p) => p.body.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s: { spans: any[] }) => s.spans)));
  return { posts, fetch, spans };
}

const scrape = async (url: string): Promise<string> => (await fetch(url)).text();

/** Until `check` holds, for at most 5 s. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const end = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const tapOf = (inst: { host: unknown }): Tap => (inst.host as { tap: Tap }).tap;

test("with no endpoint nothing is sent; an endpoint at a publish sends each run's spans; the close sends what waits", async () => {
  const dir = await scratchInstance("traces");
  const sink = collector();
  try {
    const inst = await startInstance({
      dir,
      store: new SqliteSnapshotStore(":memory:"),
      signingKey: KEY,
      orchestratorName: "jr2-team",
      traceFetch: sink.fetch,
    });
    let closed = false;
    try {
      await publishTree(inst, dir, { "workflows/done.ts": endsSrc("done"), "jr2.config.ts": config() });
      const { runId: quiet } = await inst.host.start("done");
      await until(
        async () => (await scrape(inst.metricsUrl)).includes(`run_id="${quiet}"`),
        "the first run's exemplar",
      );
      // No endpoint: the exemplar names the run alone.
      assert.ok(!(await scrape(inst.metricsUrl)).includes("trace_id="));

      await publishTree(inst, dir, {
        "workflows/done.ts": endsSrc("done"),
        "jr2.config.ts": config("http://collector:4318"),
      });
      const { runId } = await inst.host.start("done");
      const text = await scrape(inst.metricsUrl);
      await until(
        async () => (await scrape(inst.metricsUrl)).includes(`run_id="${runId}"`),
        "the second run's exemplar",
      );
      assert.ok((await scrape(inst.metricsUrl)).includes(`trace_id="${traceIdOf(runId)}",run_id="${runId}"`));
      assert.match(text, /^jr2_dropped_spans_total 0\.0$/m);

      await inst.close();
      closed = true;
      // The close sent the root span of the second run, and nothing of the first.
      assert.ok(sink.posts.length >= 1);
      for (const post of sink.posts) assert.equal(post.url, "http://collector:4318/v1/traces");
      const resource = sink.posts[0]!.body.resourceSpans[0]!.resource.attributes;
      assert.deepEqual(resource, [
        { key: "service.name", value: { stringValue: "jr2" } },
        { key: "service.namespace", value: { stringValue: "jr2-team" } },
        { key: "service.version", value: { stringValue: KIT_VERSION } },
      ]);
      const spans = sink.spans();
      assert.ok(spans.some((s) => s.traceId === traceIdOf(runId) && s.name === "run done" && !s.parentSpanId));
      assert.ok(!spans.some((s) => s.traceId === traceIdOf(quiet)));
    } finally {
      if (!closed) await inst.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a publish that removes the endpoint stops the spans: a later run sends none, and its exemplar names no trace", async () => {
  const dir = await scratchInstance("traces-off");
  const dbDir = await mkdtemp(join(tmpdir(), "jr2-traces-"));
  const sink = collector();
  try {
    const store = new SqliteSnapshotStore(join(dbDir, "state.db"));
    const inst = await startInstance({ dir, store, signingKey: KEY, traceFetch: sink.fetch });
    try {
      await publishTree(inst, dir, { "workflows/done.ts": endsSrc("done"), "jr2.config.ts": config("http://c") });
      await publishTree(inst, dir, { "workflows/done.ts": endsSrc("done"), "jr2.config.ts": config() });
      const { runId } = await inst.host.start("done");
      await until(async () => (await scrape(inst.metricsUrl)).includes(`run_id="${runId}"`), "the run's exemplar");
      assert.ok(!(await scrape(inst.metricsUrl)).includes("trace_id="));
    } finally {
      await inst.close();
    }
    assert.equal(sink.posts.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(dbDir, { recursive: true, force: true });
  }
});

test("the boot of an Instance whose current Assembly sets an endpoint sends spans from the start", async () => {
  const dir = await scratchInstance("traces-boot");
  const dbDir = await mkdtemp(join(tmpdir(), "jr2-traces-"));
  const dbPath = join(dbDir, "state.db");
  const sink = collector();
  try {
    const first = await startInstance({ dir, store: new SqliteSnapshotStore(dbPath), signingKey: KEY });
    try {
      await publishTree(first, dir, { "workflows/done.ts": endsSrc("done"), "jr2.config.ts": config("http://c") });
    } finally {
      await first.close();
    }
    const second = await startInstance({
      dir,
      store: new SqliteSnapshotStore(dbPath),
      signingKey: KEY,
      traceFetch: sink.fetch,
    });
    let runId: string;
    try {
      ({ runId } = await second.host.start("done"));
      await until(
        async () => (await scrape(second.metricsUrl)).includes(`trace_id="${traceIdOf(runId)}"`),
        "the exemplar's trace id",
      );
    } finally {
      await second.close();
    }
    assert.ok(sink.spans().some((s) => s.traceId === traceIdOf(runId) && s.name === "run done"));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(dbDir, { recursive: true, force: true });
  }
});

test("a publish whose endpoint is not a literal URL is refused", async () => {
  const dir = await scratchInstance("traces-bad");
  try {
    const inst = await startInstance({ dir, store: new SqliteSnapshotStore(":memory:"), signingKey: KEY });
    try {
      const answer = await admitTree(inst, dir, {
        "workflows/done.ts": endsSrc("done"),
        "jr2.config.ts": "export default { traces: { endpoint: process.env.JR2_NO_SUCH_VAR } };\n",
      });
      assert.match(JSON.stringify(answer), /at traces\.endpoint: expected a URL, got undefined/);
    } finally {
      await inst.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("each conversation's new kept entries reach the tap, with no text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-traces-"));
  try {
    const conversations = new ConversationStore(":memory:");
    const inst = await startInstance({
      dir,
      store: new SqliteSnapshotStore(":memory:"),
      conversations,
      signingKey: KEY,
    });
    try {
      const heard: TapEvent[] = [];
      tapOf(inst).listen((e) => {
        if (e.type === "kept-entries") heard.push(e);
      });
      conversations.append("run-1", "run-1/coder", "coder", [
        { id: "e-1", seq: 1, at: "2026-12-15T10:00:01.000Z", kind: "bash", text: "rm -rf secret" },
      ]);
      assert.deepEqual(heard, [
        {
          type: "kept-entries",
          runId: "run-1",
          instanceId: "run-1/coder",
          entries: [{ id: "e-1", seq: 1, at: "2026-12-15T10:00:01.000Z", kind: "bash" }],
        },
      ]);
      assert.ok(!JSON.stringify(heard).includes("secret"));
    } finally {
      await inst.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
