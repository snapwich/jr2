// The cost of the guest agent's wire (ADR-0084) beside the confined stdio spawner (ADR-0076): the
// same frames, on a socketpair to a local child, or on loopback TLS to `jr2-guest`. Each op runs one
// at a time, so each time is one round trip and the work of the op.
//
//   node packages/harness/scripts/guest-bench.ts
//
// It builds `effector` and `jr2-guest` with Go (as the tests do), and prints the median and the
// 95th percentile of each op, in ms, one plain line each. It is a measure on this host, not a gate.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { childPolicy, type ChildPolicy } from "../src/children.ts";
import { testConfiner, testGuestTransport } from "../test/support/children.ts";

const STATS = 500;
const READS = 500;
const SPAWNS = 200;

const root = mkdtempSync(join(tmpdir(), "jr2-guest-bench-"));
// A folder for the domain to be denied, beside TMPDIR and not in it, as `/run/jr2` is in a pod.
const denied = mkdtempSync(join(dirname(tmpdir()), "jr2-guest-bench-denied-"));
const file = join(root, "4k.bin");
writeFileSync(file, Buffer.alloc(4096, 0x61));

function policy(guest: boolean): ChildPolicy {
  return childPolicy({
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: root },
    confiner: testConfiner(),
    standIns: new Map(),
    control: undefined,
    deny: [denied],
    read: [],
    log: () => {},
    ...(guest ? { transport: testGuestTransport() } : {}),
  });
}

async function times(n: number, op: () => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await op();
    out.push(performance.now() - t0);
  }
  return out;
}

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

async function bench(name: string, children: ChildPolicy): Promise<void> {
  const s = children.spawner;
  const spawnTrue = async () => {
    const exit = await s.spawn({ argv: ["/bin/true"], env: children.env, cwd: root }).exited;
    if (exit.code !== 0) throw new Error(`/bin/true exited ${exit.code}`);
  };
  // One of each first: the guest agent's first connection, and the first start of the spawner.
  await s.stat(file);
  await s.read(file);
  await spawnTrue();
  for (const [op, n, run] of [
    ["stat", STATS, () => s.stat(file)],
    ["read 4KiB", READS, () => s.read(file)],
    ["spawn /bin/true", SPAWNS, spawnTrue],
  ] as const) {
    const t = (await times(n, run)).sort((a, b) => a - b);
    console.log(
      `${name.padEnd(16)} ${op.padEnd(16)} n=${String(n).padEnd(4)} median ${quantile(t, 0.5).toFixed(3)} ms  p95 ${quantile(t, 0.95).toFixed(3)} ms`,
    );
  }
  s.close();
}

try {
  await bench("stdio spawner", policy(false));
  await bench("guest agent TLS", policy(true));
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(denied, { recursive: true, force: true });
}
