// The metrics listener (ADR-0087): `GET /metrics` on a port of its own, from the start of the
// Instance, before any publish; 404 for another path, 405 for another method.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import {
  listenMetrics,
  METRICS_CACHE_MS,
  METRICS_MAX_CONNECTIONS,
  METRICS_TIMEOUTS,
} from "../../src/telemetry/metrics-listener.ts";
import { OPENMETRICS_CONTENT_TYPE } from "../../src/telemetry/metrics.ts";
import { startInstance } from "../../src/server/instance.ts";
import { SqliteSnapshotStore } from "../../src/runs/snapshot-store.ts";
import { KIT_VERSION } from "../../src/config/config.ts";
import { METRICS_PORT } from "../../src/config/names.ts";

const KEY = Buffer.alloc(32, 3);
/** The servers of this process that listen now. */
const servers = (): number =>
  (process as unknown as { _getActiveHandles(): Array<{ listening?: boolean }> })
    ._getActiveHandles()
    .filter((h) => h.listening === true).length;

test("METRICS_PORT is 9464", () => {
  assert.equal(METRICS_PORT, 9464);
});

test("GET /metrics answers the text with the OpenMetrics content type; another path 404, another method 405", async () => {
  let scrapes = 0;
  const listener = await listenMetrics({
    text: () => `n ${++scrapes}\n# EOF\n`,
    port: 0,
    hostname: "127.0.0.1",
    cacheMs: 0,
  });
  try {
    const base = `http://127.0.0.1:${listener.address.port}`;
    const ok = await fetch(`${base}/metrics`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), OPENMETRICS_CONTENT_TYPE);
    assert.equal(await ok.text(), "n 1\n# EOF\n");
    const query = await fetch(`${base}/metrics?x=1`);
    assert.equal(await query.text(), "n 2\n# EOF\n");
    const other = await fetch(`${base}/other`);
    assert.equal(other.status, 404);
    await other.body?.cancel();
    const post = await fetch(`${base}/metrics`, { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
    await post.body?.cancel();
  } finally {
    await listener.close();
  }
});

test("a request target that is not a URL answers 404 and the listener goes on", async () => {
  const listener = await listenMetrics({ text: () => "# EOF\n", port: 0, hostname: "127.0.0.1" });
  try {
    for (const target of ["//[", "http://[/metrics"]) {
      const answer = await new Promise<string>((resolve, reject) => {
        const socket = connect(listener.address.port, "127.0.0.1", () => {
          socket.write(`GET ${target} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`);
        });
        let got = "";
        socket.on("data", (chunk) => (got += chunk.toString()));
        socket.on("end", () => resolve(got));
        socket.on("error", reject);
      });
      assert.match(answer, /^HTTP\/1\.1 404 /);
    }
    assert.equal((await fetch(`http://127.0.0.1:${listener.address.port}/metrics`)).status, 200);
  } finally {
    await listener.close();
  }
});

test("a text that throws answers 500 and the listener goes on", async () => {
  let broken = true;
  const listener = await listenMetrics({
    text: () => {
      if (broken) throw new Error("broken");
      return "# EOF\n";
    },
    port: 0,
    hostname: "127.0.0.1",
  });
  try {
    const url = `http://127.0.0.1:${listener.address.port}/metrics`;
    const failed = await fetch(url);
    assert.equal(failed.status, 500);
    await failed.body?.cancel();
    broken = false;
    assert.equal((await fetch(url)).status, 200);
  } finally {
    await listener.close();
  }
});

test("an Instance serves its metrics before any publish, not on the API port, and closes them with itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-metrics-"));
  try {
    const inst = await startInstance({ dir, store: new SqliteSnapshotStore(":memory:"), signingKey: KEY });
    assert.equal(inst.assembly, null);
    assert.equal(inst.metricsUrl, `http://127.0.0.1:${inst.metricsListener.port}/metrics`);
    const scrape = await fetch(inst.metricsUrl);
    assert.equal(scrape.status, 200);
    assert.equal(scrape.headers.get("content-type"), OPENMETRICS_CONTENT_TYPE);
    const text = await scrape.text();
    assert.ok(text.includes(`jr2_kit_info{version="${KIT_VERSION}"} 1\n`));
    assert.ok(text.includes("jr2_kube_relists_total 0.0\n"));
    assert.ok(text.endsWith("# EOF\n"));
    const api = await fetch(`${inst.url}/metrics`);
    assert.notEqual(api.headers.get("content-type"), OPENMETRICS_CONTENT_TYPE);
    await api.body?.cancel();
    await inst.close();
    await assert.rejects(fetch(inst.metricsUrl));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a later step of the boot that throws closes the metrics listener", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-metrics-"));
  const before = servers();
  try {
    await assert.rejects(
      startInstance({
        dir,
        store: new SqliteSnapshotStore(":memory:"),
        signingKey: KEY,
        assembly: { current: { root: dir, hash: "a".repeat(64), kitVersion: KIT_VERSION } },
        importWorkflows: () => Promise.reject(new Error("the discovery failed")),
      }),
    );
    assert.equal(servers(), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M-6: one text of the metrics answers each scrape for METRICS_CACHE_MS, so a flood of scrapes makes one text a second", async () => {
  let made = 0;
  let clock = 1_000_000;
  const listener = await listenMetrics({
    text: () => `n ${++made}\n# EOF\n`,
    port: 0,
    hostname: "127.0.0.1",
    now: () => clock,
  });
  try {
    const url = `http://127.0.0.1:${listener.address.port}/metrics`;
    const texts = await Promise.all(Array.from({ length: 50 }, () => fetch(url).then((r) => r.text())));
    assert.equal(made, 1, "fifty scrapes in one second made one text");
    assert.ok(texts.every((t) => t === "n 1\n# EOF\n"));
    clock += METRICS_CACHE_MS - 1;
    assert.equal(await (await fetch(url)).text(), "n 1\n# EOF\n");
    clock += 1;
    assert.equal(await (await fetch(url)).text(), "n 2\n# EOF\n", "a text one second old is made again");
    clock -= 10_000;
    assert.equal(await (await fetch(url)).text(), "n 3\n# EOF\n", "a clock that went back makes it again");
  } finally {
    await listener.close();
  }
});

test("M-6: the listener holds at most METRICS_MAX_CONNECTIONS connections, and a slow request has a bound on its time", async () => {
  assert.equal(METRICS_MAX_CONNECTIONS, 64);
  assert.deepEqual(METRICS_TIMEOUTS, { headersTimeout: 5_000, requestTimeout: 10_000 });
  const listener = await listenMetrics({ text: () => "# EOF\n", port: 0, hostname: "127.0.0.1" });
  const sockets: ReturnType<typeof connect>[] = [];
  try {
    // Each idle connection holds a place; past the bound, Node closes the new one at once.
    const closed: boolean[] = [];
    for (let i = 0; i < METRICS_MAX_CONNECTIONS + 5; i++) {
      const s = connect(listener.address.port, "127.0.0.1");
      const at = i;
      closed[at] = false;
      s.on("close", () => (closed[at] = true));
      s.on("error", () => {});
      sockets.push(s);
      await new Promise((r) => s.once("connect", r));
    }
    await new Promise((r) => setTimeout(r, 200));
    const over = closed.slice(METRICS_MAX_CONNECTIONS).filter(Boolean).length;
    assert.equal(over, 5, "each connection past the bound is closed");
    assert.equal(closed.slice(0, METRICS_MAX_CONNECTIONS).filter(Boolean).length, 0);
  } finally {
    for (const s of sockets) s.destroy();
    await listener.close();
  }
});
