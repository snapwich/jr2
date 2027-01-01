// The metrics of the Orchestrator's process (ADR-0087): the answers of the API listener by their
// class, the state volume, the event-loop lag, and the counts of the process (watch re-lists,
// dial retries) as levels read at each scrape. A count of the process is read as a growth.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedFetch, startInstance, watchEventLoopLag } from "../../src/server/instance.ts";
import { SqliteSnapshotStore } from "../../src/runs/snapshot-store.ts";
import { KIT_VERSION } from "../../src/config/config.ts";
import { kubeClient } from "../../src/cluster/kube-client.ts";
import { kubeFunctions } from "../../src/cluster/function-kube.ts";
import { fakeKube } from "../_fake-kube.ts";
import { waitFor } from "../_fixtures.ts";
import { plainSrc, publishTree, scratchInstance } from "../_assembly.ts";

const KEY = Buffer.alloc(32, 3);

/** The value of one sample in an OpenMetrics text, or `undefined` when the text has none. */
function sample(text: string, name: string): number | undefined {
  const line = text.split("\n").find((l) => l.startsWith(`${name} `));
  return line === undefined ? undefined : Number(line.slice(name.length + 1));
}

const scrape = async (url: string): Promise<string> => (await fetch(url)).text();

test("countedFetch counts each answer's status, and a throw as a 500 that goes on to the server", async () => {
  const statuses: number[] = [];
  const ok = countedFetch(
    async () => new Response("x", { status: 404 }),
    (s) => statuses.push(s),
  );
  assert.equal((await ok(new Request("http://x/"))).status, 404);
  const broken = countedFetch(
    async () => {
      throw new Error("hono broke");
    },
    (s) => statuses.push(s),
  );
  await assert.rejects(broken(new Request("http://x/")), /hono broke/);
  assert.deepEqual(statuses, [404, 500]);
});

test("each answer of the API listener counts by its class; the scrape of the metrics is not one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-metrics-"));
  try {
    const inst = await startInstance({
      dir,
      store: new SqliteSnapshotStore(":memory:"),
      signingKey: KEY,
      metricsCacheMs: 0,
    });
    try {
      const before = await scrape(inst.metricsUrl);
      const ok0 = sample(before, 'jr2_http_responses_total{class="2xx"}') ?? 0;
      const missing0 = sample(before, 'jr2_http_responses_total{class="4xx"}') ?? 0;

      for (const path of ["/healthz", "/readyz"]) {
        const res = await fetch(`${inst.url}${path}`);
        assert.equal(res.status, 200);
        await res.body?.cancel();
      }
      const denied = await fetch(`${inst.url}/runs`);
      assert.equal(Math.floor(denied.status / 100), 4, String(denied.status));
      await denied.body?.cancel();
      await scrape(inst.metricsUrl);

      const after = await scrape(inst.metricsUrl);
      assert.equal((sample(after, 'jr2_http_responses_total{class="2xx"}') ?? 0) - ok0, 2);
      assert.equal((sample(after, 'jr2_http_responses_total{class="4xx"}') ?? 0) - missing0, 1);
      assert.equal(sample(after, 'jr2_http_responses_total{class="5xx"}'), 0);
      assert.equal(sample(after, `jr2_kit_info{version="${KIT_VERSION}"}`), 1);
      // The counts of the process are levels of the scrape: present from the start.
      assert.equal(typeof sample(after, "jr2_kube_relists_total"), "number");
      assert.equal(typeof sample(after, "jr2_dial_retries_total"), "number");
    } finally {
      await inst.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an Instance on its volume serves the figures of its state volume; one with a store of its own does not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-metrics-"));
  try {
    const inst = await startInstance({ dir, signingKey: KEY, stateVolume: "1Gi" });
    try {
      const text = await scrape(inst.metricsUrl);
      const used = sample(text, "jr2_state_volume_used_bytes");
      const size = sample(text, "jr2_state_volume_size_bytes");
      assert.ok(used !== undefined && used > 0, `the databases have bytes: ${used}`);
      assert.ok(size !== undefined && size > 0 && size <= 1024 ** 3, `the smaller of the claim and the disk: ${size}`);
    } finally {
      await inst.close();
    }

    const other = await startInstance({ dir, store: new SqliteSnapshotStore(":memory:"), signingKey: KEY });
    try {
      const text = await scrape(other.metricsUrl);
      assert.equal(sample(text, "jr2_state_volume_used_bytes"), undefined);
      assert.equal(sample(text, "jr2_state_volume_size_bytes"), undefined);
    } finally {
      await other.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an Instance serves the pods of its functions, read from the objects that the cluster has (ADR-0087)", async (t) => {
  const kube = fakeKube();
  const pods = kubeFunctions({
    namespace: "ns",
    client: kubeClient({ baseUrl: "http://kube", token: async () => kube.token, fetch: kube.fetch }),
    signingKey: KEY,
    backoffMs: 5,
    log: () => {},
  });
  const dir = await mkdtemp(join(tmpdir(), "jr2-metrics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inst = await startInstance({
    dir,
    store: new SqliteSnapshotStore(":memory:"),
    signingKey: KEY,
    metricsCacheMs: 0,
    functions: { pods, workspaceObject: async () => undefined },
  });
  t.after(() => inst.close());
  const ready = async () => sample(await scrape(inst.metricsUrl), 'jr2_function_pods{kind="script",state="ready"}');
  assert.equal(await ready(), undefined);
  pods.keepReady([{ assembly: "0123456789ab", size: 1 }]);
  const written = () => kube.writes.find((w) => w.method === "POST");
  await waitFor(() => written() !== undefined);
  const { name } = (written()!.body as { metadata: { name: string } }).metadata;
  assert.equal(await ready(), undefined, "its pod is not ready");
  const pod = { name, uid: "u", ip: "10.0.0.1", ready: true };
  kube.setStatus("functions", name, { phase: "Running", pod, levels: { kernel: "own" } });
  await waitFor(() => pods.counts().length === 1);
  assert.equal(await ready(), 1);
});

test("the event-loop lag is the mean lag of the last full window, none before the first window ends", async () => {
  const lag = watchEventLoopLag(100);
  try {
    assert.equal(lag.read(), undefined, "no window has ended");
    // Block the loop for 60 ms inside the window.
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        const end = Date.now() + 60;
        while (Date.now() < end);
        resolve();
      }, 10),
    );
    const until = Date.now() + 5_000;
    while (lag.read() === undefined && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const seconds = lag.read();
    assert.ok(seconds !== undefined && seconds > 0 && seconds < 1, String(seconds));
  } finally {
    lag.stop();
  }
});

test("an Instance gives the RunHost the config's models at a publish and at the boot (ADR-0087)", async () => {
  const dir = await scratchInstance("metrics-models");
  const dbDir = await mkdtemp(join(tmpdir(), "jr2-metrics-"));
  const dbPath = join(dbDir, "state.db");
  const config =
    `export default { harness: { provider: { id: "vllm", api: "openai-completions", ` +
    `baseUrl: "http://x", models: { "Qwen/Q": {} } } } };\n`;
  const label = (inst: { host: unknown }) =>
    (inst.host as { modelLabel(model: string): string }).modelLabel("vllm/Qwen/Q");
  try {
    const first = await startInstance({ dir, store: new SqliteSnapshotStore(dbPath), signingKey: KEY });
    try {
      assert.equal(label(first), "other", "no Assembly: no model of a config");
      await publishTree(first, dir, { "workflows/echo.ts": plainSrc("echo"), "jr2.config.ts": config });
      assert.equal(label(first), "vllm/Qwen/Q", "the publish gives the config");
    } finally {
      await first.close();
    }
    const second = await startInstance({ dir, store: new SqliteSnapshotStore(dbPath), signingKey: KEY });
    try {
      assert.equal(label(second), "vllm/Qwen/Q", "the boot gives the current Assembly's config");
      const dropped =
        `export default { harness: { provider: { id: "vllm", api: "openai-completions", ` +
        `baseUrl: "http://x", models: { "Qwen/R": {} } } } };\n`;
      await publishTree(second, dir, { "workflows/echo.ts": plainSrc("echo"), "jr2.config.ts": dropped });
      assert.equal(label(second), "other", "a model that the new config drops counts as `other`");
      assert.equal(
        (second.host as unknown as { modelLabel(model: string): string }).modelLabel("vllm/Qwen/R"),
        "vllm/Qwen/R",
        "the new config's model counts under its name",
      );
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(dbDir, { recursive: true, force: true });
  }
});

test("a scrape of an Instance counts the deliveries at its Hook door (ADR-0087)", async () => {
  const dir = await scratchInstance("metrics-hooks");
  try {
    const inst = await startInstance({ dir, store: new SqliteSnapshotStore(":memory:"), signingKey: KEY });
    try {
      const post = async () => {
        const answer = await fetch(`${inst.url}/hooks/nope`, { method: "POST", body: "{}" });
        await answer.body?.cancel();
        return answer.status;
      };
      assert.equal(await post(), 503);
      await publishTree(inst, dir, { "workflows/echo.ts": plainSrc("echo") });
      assert.equal(await post(), 404);
      const text = await scrape(inst.metricsUrl);
      assert.equal(sample(text, 'jr2_hook_deliveries_total{hook="unknown",result="no-assembly"}'), 1);
      assert.equal(sample(text, 'jr2_hook_deliveries_total{hook="unknown",result="not-declared"}'), 1);
    } finally {
      await inst.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
