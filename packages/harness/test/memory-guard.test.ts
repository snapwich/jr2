// The memory guard (ADR-0061, layer 4): the decision, with injected cgroup readers and recorded
// effects — no real cgroup, no real kill. The process-killing side is thin on purpose (read
// `cgroup.procs`, SIGKILL all but PID 1 and the Harness, empty `/dev/shm`) and gets one test of
// its own against a temp directory shaped like the cgroupfs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentPids,
  causeOf,
  cgroupReader,
  clearShm,
  FOLD_MS,
  formatBytes,
  MEMORY_LIMIT_KILLED,
  MemoryGuard,
} from "../src/memory-guard.ts";

const Mi = 1024 * 1024;
const Gi = 1024 * Mi;

/** A guard over a scripted cgroup: `usage` is read in order (the last value repeats). */
function rig(limit: number | undefined, usage: Array<number | undefined>) {
  const effects: string[] = [];
  let i = 0;
  const guard = new MemoryGuard(
    {
      limit: () => limit,
      usage: () => usage[Math.min(i++, usage.length - 1)],
    },
    {
      killAgentProcesses: () => (effects.push("kill"), 1),
      clearShm: () => void effects.push("clear-shm"),
      log: (line) => void effects.push(`log: ${line}`),
    },
  );
  return { guard, effects };
}

test("below the threshold the guard does nothing", () => {
  const { guard, effects } = rig(2 * Gi, [Math.floor(1.7 * Gi)]);
  const watch = guard.watch();
  guard.check();
  watch.end();
  assert.deepEqual(effects, []);
  assert.equal(watch.verdict(), undefined);
});

test("near the limit it kills the Agent's processes, checks again, clears /dev/shm, and names the peak", () => {
  const { guard, effects } = rig(2 * Gi, [Math.floor(1.9 * Gi), 200 * Mi]);
  const watch = guard.watch();
  guard.check();
  watch.end();
  assert.deepEqual(effects.slice(0, 2), ["kill", "clear-shm"]);
  assert.equal(watch.verdict(), `${MEMORY_LIMIT_KILLED} (peak 1.9Gi of 2Gi); use fewer workers or a larger Size`);
  assert.match(watch.verdict() ?? "", /^killed: memory limit \(peak /);
});

test("usage still near the limit after the kill is killed again — a fork raced the first list", () => {
  const { guard, effects } = rig(2 * Gi, [Math.floor(1.95 * Gi), Math.floor(1.9 * Gi), 100 * Mi]);
  guard.watch();
  guard.check();
  assert.deepEqual(effects.slice(0, 3), ["kill", "kill", "clear-shm"]);
});

test("every running bash call hears the verdict; a call that started after it does not", () => {
  const { guard } = rig(1 * Gi, [Gi, 0, 0]);
  const a = guard.watch();
  const b = guard.watch();
  guard.check();
  a.end();
  b.end();
  const later = guard.watch();
  guard.check();
  later.end();
  assert.ok(a.verdict() && b.verdict());
  assert.equal(later.verdict(), undefined);
});

test("the guard is off when memory.max is `max` or unreadable, or memory.stat is", () => {
  for (const [limit, usage] of [
    [undefined, 10 * Gi],
    [1 * Gi, undefined],
  ] as const) {
    const { guard, effects } = rig(limit, [usage]);
    const watch = guard.watch();
    guard.check();
    assert.deepEqual(effects, []);
    assert.equal(watch.verdict(), undefined);
  }
});

test("the guard polls from the Harness's start, with or without a bash call — a leftover dev server is guarded too", async () => {
  let reads = 0;
  const guard = new MemoryGuard(
    { limit: () => 1 * Gi, usage: () => (reads++, 0) },
    { killAgentProcesses: () => 0, clearShm: () => {}, log: () => {} },
  );
  assert.equal(guard.start(), true);
  // A slow computer runs the interval late: wait for the reads, with a generous bound.
  const until = async (done: () => boolean, what: string) => {
    for (const end = Date.now() + 10_000; !done(); await new Promise((r) => setTimeout(r, 5))) {
      if (Date.now() > end) assert.fail(what);
    }
  };
  await until(() => reads >= 2, "the guard polls two times with no call");
  const polled = reads;
  const watch = guard.watch();
  watch.end();
  await until(() => reads > polled, "the last call ended, the poll goes on");
  guard.stop();
  const stopped = reads;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(reads, stopped);
});

test("with no memory.max the guard does not start", async () => {
  let reads = 0;
  const guard = new MemoryGuard(
    { limit: () => undefined, usage: () => (reads++, 0) },
    { killAgentProcesses: () => 0, clearShm: () => {}, log: () => {} },
  );
  assert.equal(guard.start(), false);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(reads, 0);
});

test("a fire with no bash call running still kills the Agent's processes, clears /dev/shm and logs", () => {
  const { guard, effects } = rig(2 * Gi, [Math.floor(1.9 * Gi), 100 * Mi]);
  guard.check();
  assert.deepEqual(effects.slice(0, 2), ["kill", "clear-shm"]);
  assert.match(effects[2] ?? "", /^log: .*killed: memory limit \(peak 1\.9Gi of 2Gi\)/);
});

test("near the limit with nothing of the Agent's to kill, the guard clears /dev/shm and says nothing", () => {
  const effects: string[] = [];
  const guard = new MemoryGuard(
    { limit: () => 1 * Gi, usage: () => Gi },
    {
      killAgentProcesses: () => (effects.push("kill"), 0),
      clearShm: () => void effects.push("clear-shm"),
      log: (line) => void effects.push(`log: ${line}`),
    },
  );
  const watch = guard.watch();
  guard.check();
  watch.end();
  assert.deepEqual(effects, ["kill", "clear-shm"], "no log line every poll for memory that is the Harness's own");
  assert.equal(watch.verdict(), undefined);
});

test("the cgroup reader takes anon + shmem from memory.stat and memory.max, never memory.current", async () => {
  const root = await mkdtemp(join(tmpdir(), "jr2-cgroup-"));
  await writeFile(join(root, "memory.max"), "2147483648\n");
  await writeFile(join(root, "memory.current"), "9999999999\n");
  await writeFile(join(root, "memory.stat"), "anon 1000\nfile 5000000\nkernel 7\nshmem 234\nfile_mapped 1\n");
  const read = cgroupReader(root);
  assert.equal(read.limit(), 2 * Gi);
  assert.equal(read.usage(), 1234);
  await writeFile(join(root, "memory.max"), "max\n");
  assert.equal(read.limit(), undefined, "no limit, no guard");
  assert.equal(cgroupReader(join(root, "absent")).limit(), undefined);
  assert.equal(cgroupReader(join(root, "absent")).usage(), undefined);
});

test("the kill set is every process in the cgroup but PID 1 (tini) and the Harness", async () => {
  const root = await mkdtemp(join(tmpdir(), "jr2-cgroup-"));
  await writeFile(join(root, "cgroup.procs"), `1\n${process.pid}\n42\n43\n`);
  assert.deepEqual(agentPids(root), [42, 43]);
});

test("clearShm empties /dev/shm and leaves the directory", async () => {
  const shm = await mkdtemp(join(tmpdir(), "jr2-shm-"));
  await writeFile(join(shm, "chromium-seg"), "x");
  await mkdir(join(shm, "nested"));
  await writeFile(join(shm, "nested", "f"), "x");
  clearShm(shm);
  assert.deepEqual(await readdir(shm), []);
  clearShm(join(shm, "absent")); // no /dev/shm at all is not an error
});

test("sizes read the way a Size is written", () => {
  assert.equal(formatBytes(2 * Gi), "2Gi");
  assert.equal(formatBytes(Math.floor(1.9 * Gi)), "1.9Gi");
  assert.equal(formatBytes(512 * Mi), "512Mi");
});

test("a kill is reported to every listener, with the peak and limit as a Size is written (ADR-0062)", () => {
  const { guard } = rig(2 * Gi, [Math.floor(1.9 * Gi), 200 * Mi]);
  const kills: unknown[] = [];
  const off = guard.onKill((kill) => kills.push(kill));
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, peak: "1.9Gi", limit: "2Gi" }]);
  off();
  guard.check();
  assert.equal(kills.length, 1, "an unsubscribed listener hears nothing more");
});

test("a conversation is told a kill when its `bash` call returns the verdict, not when the guard fires (ADR-0062)", () => {
  const { guard } = rig(2 * Gi, [Math.floor(1.9 * Gi), 200 * Mi]);
  const kills: Array<{ seq: number }> = [];
  const told: Array<{ seq: number; owner: unknown }> = [];
  guard.onKill((kill) => kills.push(kill));
  guard.onTold((seq, owner) => told.push({ seq, owner }));
  const coder = { agent: "coder", instanceId: "run/body/coder" };
  const tester = { agent: "tester", instanceId: "run/body/tester" };
  // The coder's call and the tester's run when the guard fires; a third call has no owner (a test,
  // a host run); a fourth ended before the kill and gets no verdict.
  const coderCall = guard.watch(coder);
  const testerCall = guard.watch(tester);
  const ownerless = guard.watch();
  const before = guard.watch({ agent: "reviewer", instanceId: "run/body/reviewer" });
  before.end();
  guard.check();
  assert.deepEqual(told, [], "the guard fired; no answer has reached a model yet");
  assert.equal(before.verdict(), undefined);
  // The coder's call returns its verdict. The tester's is cut short — its answer never returns.
  assert.match(coderCall.verdict()!, /^killed: memory limit/);
  coderCall.told();
  ownerless.told();
  assert.match(testerCall.verdict()!, /^killed: memory limit/);
  assert.deepEqual(told, [{ seq: kills[0]!.seq, owner: coder }]);
  // A call that got no verdict tells nothing.
  before.told();
  assert.equal(told.length, 1);
});

test("a pass that finds nothing of the Agent's to kill reports nothing", () => {
  const guard = new MemoryGuard(
    { limit: () => 2 * Gi, usage: () => Math.floor(1.9 * Gi) },
    { killAgentProcesses: () => 0, clearShm: () => {}, log: () => {} },
  );
  const kills: unknown[] = [];
  guard.onKill((kill) => kills.push(kill));
  guard.check();
  assert.deepEqual(kills, []);
});

test("a usage that is no number never fires the guard (ADR-0061)", () => {
  const { guard, effects } = rig(2 * Gi, [Number.NaN]);
  const kills: unknown[] = [];
  guard.onKill((kill) => kills.push(kill));
  guard.check();
  assert.deepEqual(effects, []);
  assert.deepEqual(kills, []);
});

// ---- the kernel's count of its memory kills (ADR-0061: a kernel kill that the guard missed) ----

/** A guard over a scripted cgroup and a scripted clock: `usage`, `count` (`oom_kill`) and `ooms`
 * (`oom`; omitted, not read) are read in order (the last value repeats), and `at` moves the clock. */
function kernelRig(usage: number[], count: Array<number | undefined>, ooms?: Array<number | undefined>) {
  const effects: string[] = [];
  let u = 0;
  let c = 0;
  let now = 1_000_000;
  const guard = new MemoryGuard(
    {
      limit: () => 2 * Gi,
      usage: () => usage[Math.min(u++, usage.length - 1)],
      memoryEvents: () => {
        const i = Math.min(c++, count.length - 1);
        const oomKill = count[i];
        const oom = ooms?.[Math.min(i, ooms.length - 1)];
        return { ...(oomKill === undefined ? {} : { oomKill }), ...(oom === undefined ? {} : { oom }) };
      },
    },
    {
      killAgentProcesses: () => (effects.push("kill"), 1),
      clearShm: () => void effects.push("clear-shm"),
      log: (line) => void effects.push(`log: ${line}`),
    },
    () => now,
  );
  const kills: unknown[] = [];
  guard.onKill((kill) => kills.push(kill));
  return { guard, effects, kills, at: (ms: number) => void (now += ms) };
}

test("a kernel kill that the guard missed is reported once, with the count of processes and no peak (ADR-0061)", () => {
  // The guard never reads usage near the limit (page tables it does not read); the kernel's count
  // goes from 0 to 1.
  const { guard, kills, effects, at } = kernelRig([100 * Mi], [0, 1]);
  const watch = guard.watch({ agent: "coder", instanceId: "run/body/coder" });
  guard.check(); // the base: 0
  at(15);
  guard.check(); // the rise: held for a kill of the guard
  assert.deepEqual(kills, [], "a rise waits FOLD_MS for a kill of the guard");
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 1 }]);
  assert.ok(!effects.includes("kill"), "the guard killed nothing: the kernel did");
  assert.match(effects.at(-1)!, /^log: jr2 harness: the kernel killed one process of this container for memory/);
  at(FOLD_MS);
  guard.check();
  assert.equal(kills.length, 1, "one rise, one report");
  watch.end();
  assert.equal(watch.verdict(), undefined, "no bash call gets a verdict: the guard cannot say whose process died");
});

test("the first read of the kernel's count is the base: a kill before the guard started is not reported", () => {
  const { guard, kills, at } = kernelRig([100 * Mi], [3]);
  guard.check();
  at(2 * FOLD_MS);
  guard.check();
  assert.deepEqual(kills, []);
});

test("rises before the report add up, and a count that cannot be read keeps what was seen", () => {
  const { guard, kills, at } = kernelRig([100 * Mi], [0, 1, undefined, 3]);
  guard.check();
  at(15);
  guard.check(); // +1
  at(15);
  guard.check(); // unreadable: the rise stays
  at(15);
  guard.check(); // +2
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 3 }]);
});

test("a kernel kill just after a kill of the guard is the same spike: one report, the guard's (ADR-0061)", () => {
  // The guard fires at the second poll; the kernel's count rises on the third.
  const { guard, kills, at } = kernelRig([100 * Mi, Math.floor(1.9 * Gi), 100 * Mi], [0, 0, 1]);
  guard.check();
  at(15);
  guard.check();
  at(15);
  guard.check();
  at(2 * FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, peak: "1.9Gi", limit: "2Gi" }], "the guard's kill, and no second report");
});

test("a kernel kill just before a kill of the guard is the same spike: one report, the guard's (ADR-0061)", () => {
  // The kernel's count rises at the second poll; the guard fires at the third.
  const { guard, kills, at } = kernelRig([100 * Mi, 100 * Mi, Math.floor(1.9 * Gi), 100 * Mi], [0, 1]);
  guard.check();
  at(15);
  guard.check();
  at(15);
  guard.check();
  at(2 * FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, peak: "1.9Gi", limit: "2Gi" }]);
});

test("a kernel kill well after a kill of the guard is a kill of its own", () => {
  const { guard, kills, at } = kernelRig([Math.floor(1.9 * Gi), 100 * Mi], [0, 0, 1]);
  guard.check(); // the guard fires; the base is 0
  at(2 * FOLD_MS);
  guard.check();
  at(15);
  guard.check(); // the rise
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [
    { seq: 1, peak: "1.9Gi", limit: "2Gi" },
    { seq: 2, limit: "2Gi", processes: 1 },
  ]);
});

test("a kernel count that goes down is a new base, not a kill", () => {
  const { guard, kills, at } = kernelRig([100 * Mi], [5, 0, 0]);
  guard.check();
  at(15);
  guard.check();
  at(2 * FOLD_MS);
  guard.check();
  assert.deepEqual(kills, []);
});

test("the cgroup reader takes oom and oom_kill from memory.events", async () => {
  const root = await mkdtemp(join(tmpdir(), "jr2-cgroup-"));
  await writeFile(join(root, "memory.events"), "low 0\nhigh 0\nmax 12\noom 2\noom_kill 1\noom_group_kill 0\n");
  assert.deepEqual(cgroupReader(root).memoryEvents?.(), { oomKill: 1, oom: 2 });
  await writeFile(join(root, "memory.events"), "low 0\noom 0\n");
  assert.deepEqual(cgroupReader(root).memoryEvents?.(), { oom: 0 }, "no oom_kill line, no count");
  await writeFile(join(root, "memory.events"), "oom x\noom_kill 3\n");
  assert.deepEqual(cgroupReader(root).memoryEvents?.(), { oomKill: 3 }, "a count that is no number is none");
  assert.equal(cgroupReader(join(root, "absent")).memoryEvents?.(), undefined);
});

// ---- the cause of a kernel kill (ADR-0061): the container's limit, or the Sandbox out of memory ----

test("a kernel kill with a rise of oom is at the container's limit; with none, the Sandbox ran out of memory (ADR-0061)", () => {
  // Measured in a Kata guest: a spike in the Harness container raises oom and oom_kill; a User
  // Container with no split that fills the guest raises the Harness container's oom_kill alone.
  for (const [ooms, cause] of [
    [[0, 1], "limit"],
    [[0, 0], "sandbox"],
  ] as const) {
    const { guard, kills, effects, at } = kernelRig([100 * Mi], [0, 1], [...ooms]);
    guard.check();
    at(15);
    guard.check();
    at(FOLD_MS);
    guard.check();
    assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 1, cause }]);
    assert.match(
      effects.at(-1)!,
      cause === "limit"
        ? /for memory at its limit \(oom rose with oom_kill/
        : /below its limit: the Sandbox ran out of memory/,
    );
  }
});

test("the kernel counts oom before the kill it makes for it: a rise of oom a poll before the kill is the kill's", () => {
  const { guard, kills, at } = kernelRig([100 * Mi], [0, 0, 1], [0, 1, 1]);
  guard.check();
  at(15);
  guard.check(); // oom rose; oom_kill not yet
  at(15);
  guard.check(); // oom_kill rose
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 1, cause: "limit" }]);
});

test("a guard that did not poll while its container was at its limit still tells the limit: the base is an earlier poll's read", () => {
  // Measured in a Kata guest: at its limit the container stalls the guard; the first poll after
  // 3.7 s reads oom 0 -> 2 and oom_kill 0 -> 1 together.
  const { guard, kills, at } = kernelRig([100 * Mi], [0, 0, 1], [0, 0, 2]);
  guard.check();
  at(15);
  guard.check();
  at(3_700);
  guard.check();
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 1, cause: "limit" }]);
});

test("a rise of oom long before a kernel kill is not its cause", () => {
  const { guard, kills, at } = kernelRig([100 * Mi], [0, 0, 0, 1], [0, 1, 1, 1]);
  guard.check();
  at(15);
  guard.check(); // oom rose, and no kill came for it
  at(3 * FOLD_MS);
  guard.check();
  at(15);
  guard.check(); // oom_kill rose, and oom did not
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 1, cause: "sandbox" }]);
});

test("where the guard cannot tell the cause, the kill has none: fewer oom than kills, or oom unread", () => {
  {
    const { guard, kills, effects, at } = kernelRig([100 * Mi], [0, 3], [0, 1]);
    guard.check();
    at(15);
    guard.check();
    at(FOLD_MS);
    guard.check();
    assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 3 }], "1 oom for 3 kills: some may be the Sandbox's");
    assert.match(effects.at(-1)!, /cannot tell whether at its limit/);
  }
  {
    const { guard, kills, at } = kernelRig([100 * Mi], [0, 1]);
    guard.check();
    at(15);
    guard.check();
    at(FOLD_MS);
    guard.check();
    assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 1 }], "no oom read, no cause");
  }
  {
    const { guard, kills, at } = kernelRig([100 * Mi], [0, 2], [0, 5]);
    guard.check();
    at(15);
    guard.check();
    at(FOLD_MS);
    guard.check();
    assert.deepEqual(kills, [{ seq: 1, limit: "2Gi", processes: 2, cause: "limit" }], "more oom than kills: the limit");
  }
});

test("causeOf: no rise is the Sandbox's, a rise for each kill is the limit's, else none", () => {
  assert.equal(causeOf(1, 0), "sandbox");
  assert.equal(causeOf(1, 1), "limit");
  assert.equal(causeOf(2, 3), "limit");
  assert.equal(causeOf(3, 2), undefined);
  assert.equal(causeOf(1, undefined), undefined);
  assert.equal(causeOf(1, -1), undefined, "a count that went down is a new cgroup's: no cause");
});

test("a rise of oom that a kill of the guard covered is not the cause of a kernel kill just after it", () => {
  // The guard fires at the second poll; the kernel's kill of the same spike, with its oom, comes at
  // the third and is the guard's. A kill just past FOLD_MS of the guard's is a kill of its own, and
  // oom did not rise for it: the Sandbox's.
  const { guard, kills, at } = kernelRig([100 * Mi, Math.floor(1.9 * Gi), 100 * Mi], [0, 0, 1, 2], [0, 0, 1, 1]);
  guard.check();
  at(15);
  guard.check(); // the guard fires
  at(15);
  guard.check(); // oom and oom_kill rise: the guard's spike
  at(FOLD_MS - 10);
  guard.check(); // oom_kill rises again, and oom does not
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [
    { seq: 1, peak: "1.9Gi", limit: "2Gi" },
    { seq: 2, limit: "2Gi", processes: 1, cause: "sandbox" },
  ]);
});

test("an oom that the kernel counts while an earlier kill waits for its report is the next kill's cause", () => {
  // Two kills at the limit, about 1 s apart. The second spike's oom is in the read of the poll that
  // reports the first kill, and its kill is in the next read: that oom is the second kill's.
  const { guard, kills, at } = kernelRig([100 * Mi], [0, 1, 1, 2, 2], [0, 1, 2, 2, 2]);
  guard.check();
  at(15);
  guard.check(); // the first kill, with its oom
  at(FOLD_MS);
  guard.check(); // the first kill is reported; the second spike's oom is counted
  at(15);
  guard.check(); // the second kill
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [
    { seq: 1, limit: "2Gi", processes: 1, cause: "limit" },
    { seq: 2, limit: "2Gi", processes: 1, cause: "limit" },
  ]);
});

test("a rise of oom that a reported kernel kill took is not the cause of a kill after it", () => {
  // A kill at the limit, reported. A kill past FOLD_MS of it, for which oom did not rise: the Sandbox's.
  const { guard, kills, at } = kernelRig([100 * Mi], [0, 1, 1, 2, 2], [0, 1, 1, 1, 1]);
  guard.check();
  at(15);
  guard.check(); // the first kill, with its oom
  at(FOLD_MS);
  guard.check(); // reported
  at(15);
  guard.check(); // the second kill; oom did not rise
  at(FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [
    { seq: 1, limit: "2Gi", processes: 1, cause: "limit" },
    { seq: 2, limit: "2Gi", processes: 1, cause: "sandbox" },
  ]);
});

test("the guard's default clock is monotonic: a step of the wall clock does not split one spike in two", (t) => {
  let mono = 1_000;
  let wall = 1_700_000_000_000;
  t.mock.method(performance, "now", () => mono);
  t.mock.method(Date, "now", () => wall);
  const usage = [100 * Mi, Math.floor(1.9 * Gi), 100 * Mi];
  const counts = [0, 0, 1];
  let u = 0;
  let c = 0;
  const guard = new MemoryGuard(
    {
      limit: () => 2 * Gi,
      usage: () => usage[Math.min(u++, usage.length - 1)],
      memoryEvents: () => ({ oomKill: counts[Math.min(c++, counts.length - 1)]! }),
    },
    { killAgentProcesses: () => 1, clearShm: () => {}, log: () => {} },
  );
  const kills: unknown[] = [];
  guard.onKill((kill) => kills.push(kill));
  const step = (ms: number, wallMs = ms) => ((mono += ms), (wall += wallMs));
  guard.check();
  step(15);
  guard.check(); // the guard fires
  step(15, 2_900); // the host's clock steps forward (a WSL2 host, ADR-0068)
  guard.check(); // the kernel's kill of the same spike
  step(2 * FOLD_MS);
  guard.check();
  assert.deepEqual(kills, [{ seq: 1, peak: "1.9Gi", limit: "2Gi" }], "one spike, one report");
});

test("a line of memory.events with no number is no count, not a count of 0", async () => {
  const root = await mkdtemp(join(tmpdir(), "jr2-cgroup-"));
  await writeFile(join(root, "memory.events"), "oom \noom_kill \n");
  assert.deepEqual(cgroupReader(root).memoryEvents?.(), {});
  await writeFile(join(root, "memory.events"), "oom 1.5\noom_kill -1\n");
  assert.deepEqual(cgroupReader(root).memoryEvents?.(), {});
});
