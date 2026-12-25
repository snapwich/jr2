// The busy mark (ADR-0007, B-4, I-2): a run whose transition or restore ends the Orchestrator
// process at two boots in a row ends `error` at the next boot, with a fault that says why, and the
// other runs are restored. Each boot is a real process on one store on disk, and each end is a real
// `process.exit` inside the transition or the restore.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUSY_BOOTS_MAX } from "../../src/runs/run-host.ts";
import { SqliteSnapshotStore } from "../../src/runs/snapshot-store.ts";

const BOOT = fileURLToPath(new URL("./_busy-mark-boot.ts", import.meta.url));

type Restored = { reattached: string[]; lost: string[]; drifted: string[]; failed: string[]; faulted: string[] };

function boot(db: string, mode: string): { code: number | null; lines: unknown[] } {
  const r = spawnSync(process.execPath, [BOOT, db, mode], { encoding: "utf8", timeout: 60_000 });
  const lines = r.stdout
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as unknown);
  return { code: r.status, lines };
}

async function withDb(fn: (db: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-busy-"));
  try {
    await fn(join(dir, "runs.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function row(db: string, runId: string) {
  const store = new SqliteSnapshotStore(db);
  await store.init();
  try {
    return await store.load(runId);
  } finally {
    await store.close();
  }
}

test("B-4: a run whose transition ends the process at two boots in a row ends error at the third, with a fault that says why", async () => {
  assert.equal(BUSY_BOOTS_MAX, 2);
  await withDb(async (db) => {
    const first = boot(db, "start");
    assert.equal(first.code, 70, "the transition ended boot 1");
    const { runId } = first.lines[0] as { runId: string };

    const second = boot(db, "restore-send");
    assert.equal(second.code, 70, "boot 2 restored the run, and its transition ended boot 2");
    assert.deepEqual((second.lines[0] as Restored).reattached, [runId], "one boot that ended is not the run's");

    const third = boot(db, "restore");
    assert.equal(third.code, 0, "boot 3 serves");
    assert.deepEqual(third.lines[0] as Restored, {
      reattached: [],
      lost: [],
      drifted: [],
      failed: [],
      faulted: [runId],
    });
    const ended = await row(db, runId);
    assert.equal(ended?.status, "error");
    assert.match(
      String((ended?.snapshot as { fault?: string }).fault),
      /^the Orchestrator process ended at 2 boots in a row while it restored this run or took it through a transition/,
    );
    // Once ended, it stays ended.
    assert.deepEqual((boot(db, "restore").lines[0] as Restored).faulted, []);
  });
});

test("I-2: a boot that ends DURING the restore of a run counts, as one that ends in its transition does", async () => {
  await withDb(async (db) => {
    const first = boot(db, "start");
    const { runId } = first.lines[0] as { runId: string };
    assert.equal(boot(db, "restore-end").code, 70, "the restore of the run ended boot 2");
    const third = boot(db, "restore");
    assert.deepEqual((third.lines[0] as Restored).faulted, [runId], "boot 1 and boot 2 ended in the run");
  });
});

test("B-4: a boot that ends in the run once, then a boot that serves, resets the count", async () => {
  await withDb(async (db) => {
    const { runId } = boot(db, "start").lines[0] as { runId: string };
    // Boot 2 restores the run and closes: the run's restore ended, and so did the boot, on purpose.
    assert.deepEqual((boot(db, "restore").lines[0] as Restored).reattached, [runId]);
    // Boot 3 restores it again: boot 2 was a boot that served, so this is 0 boots in a row.
    const third = boot(db, "restore-send");
    assert.deepEqual((third.lines[0] as Restored).reattached, [runId]);
    assert.equal(third.code, 70);
    assert.deepEqual((boot(db, "restore").lines[0] as Restored).reattached, [runId], "one boot that ended, not two");
  });
});

test("B-4: the run that a restore ends has its Sandboxes deleted, found by its label, and the other runs are restored", async () => {
  const { RunHost } = await import("../../src/runs/run-host.ts");
  const { gatedDef, mkStore } = await import("../_fixtures.ts");
  const store = await mkStore();
  const first = new RunHost({ store });
  first.register(gatedDef());
  const a = await first.start("gated", {});
  const b = await first.start("gated", {});
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  // Two boots that ended while `a` held the mark, as the process tests above make them.
  store.markBusy(a.runId, "boot-1");
  store.takeBusy(a.runId, "boot-2");
  const deleted: string[] = [];
  const released: string[] = [];
  const port = {
    runSandboxes: async (runId: string) => (runId === a.runId ? ["ws-a-1", "ws-a-2"] : ["ws-b"]),
    destroy: async (name: string) => void deleted.push(name),
    releaseRun: async (runId: string) => void released.push(runId),
  };
  const second = new RunHost({ store, sandbox: port as never });
  second.register(gatedDef());
  const restored = await second.restore();
  assert.deepEqual(restored.faulted, [a.runId]);
  assert.deepEqual(restored.reattached, [b.runId]);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(deleted.sort(), ["ws-a-1", "ws-a-2"]);
  assert.deepEqual(released, [a.runId]);
  assert.equal((await second.read(a.runId))?.status, "error");
  await second.close();
});
