// The memory guard (ADR-0061, layer 4): the Harness guards its own cgroup, so a memory spike
// ends the Agent's processes and not the Harness. On the node's kernel, cgroup v2 and the kubelet
// set `memory.oom.group`, and a kernel OOM in the Harness container kills the whole container —
// the Harness and its conversation with it. In the Kata case (ADR-0085) the cgroup is the guest's,
// and Kata's agent sets no `memory.oom.group`: a kernel OOM there ends one process, the one with
// the highest mark (layer 3, an Agent's process), and the Harness lives. The guard gets there first: from the Harness's start it
// reads anon + shmem from `memory.stat` against `memory.max` every few milliseconds — with or
// without a `bash` call running, since the Agent's processes include a dev server left from an
// earlier call and a human's exec session — and near the limit it kills every process in the
// container except PID 1 (tini) and the Harness, checks usage again, clears `/dev/shm`, and the
// running `bash` calls, if any, answer
// `killed: memory limit (peak X of Y); use fewer workers or a larger Size` — in the same Turn and
// conversation, so the Agent can retry smaller.
//
// Never `memory.current`: it counts reclaimable page cache, and a `cargo build` would read as near
// the limit with nothing to kill. Best-effort and said so: a fast enough spike, or memory that
// anon + shmem does not show (page tables), beats any poll, and the kernel's kill stays the last
// backstop (layer 5): of the whole container on the node's kernel, of one process in a Kata guest.
// So the same poll also reads the kernel's own count of the processes that it killed for memory
// (`oom_kill` in `memory.events`). A rise that no kill of the guard explains is a kernel kill that
// the guard missed, and the Harness lives to report it, as it reports a kill of the guard: on the
// streams and in the pod's list (ADR-0062), with the count of processes and no peak. The guard's
// own SIGKILLs do not raise that count; a kernel kill within `FOLD_MS` of a kill of the guard is
// part of the same spike, which the guard's report covers (every process of the Agent died). The
// count is this container's alone: in the guest each container's cgroup namespace has its root at
// its own cgroup, so the guard cannot read another container's count. Which process the kernel
// killed, the guard cannot say. Why it killed, the guard can often say from the same file: `oom`
// counts the times the container reached its own limit and the kernel had to kill for it. A kill
// with no rise of `oom` was for memory outside that limit — the Sandbox ran out, for example
// because a User Container with no split of the Size used it (ADR-0060). The planned successor is a child
// cgroup for the Agent's processes (KEP-5474), which replaces this polling.
//
// The decision (`MemoryGuard`) takes its reads and its effects injected; the process side
// (`cgroupReader`, `killAgentProcesses`, `clearShm`) is thin on purpose.

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runIn, type ChildPolicy } from "./children.ts";
import { MAX_KILLED_PROCESSES, type KillCause } from "./wire.ts";

/** How often the guard reads the cgroup. The lab won 6/6 on amd64 at
 * 10 ms (0.8% of a core) and only half at 50 ms (ADR-0061). Turn mechanics, not an author dial. */
const POLL_MS = 15;

/** The fraction of `memory.max` at which the guard fires. The lab's guard fired at 90–96%. */
const THRESHOLD = 0.9;

/** How near in time a kernel kill and a kill of the guard must be to count as one spike, and how
 * long a kernel kill waits for a kill of the guard before it is reported alone. The guard's pass
 * (the list, the kill, the read again, `/dev/shm`) takes milliseconds; the kernel counts its kill
 * when it chooses the victim. A second leaves room for both orders. */
export const FOLD_MS = 1_000;

/** The fixed prefix of a memory kill's text — the same prefix the Orchestrator's fault reason for
 * an `OOMKilled` Harness starts with (ADR-0061, layer 5), so both read as one kind of fault. */
export const MEMORY_LIMIT_KILLED = "killed: memory limit";

/** The cgroup, as the guard reads it. `undefined` is "unreadable or unlimited": the guard is off. */
export type CgroupRead = {
  /** `memory.max` in bytes; undefined when it is `max` or cannot be read. */
  limit(): number | undefined;
  /** anon + shmem from `memory.stat`, in bytes; undefined when it cannot be read. */
  usage(): number | undefined;
  /** Two counts of `memory.events`, read together. `oomKill`: how many processes of this cgroup the
   * kernel has killed for memory, for any cause; undefined when it cannot be read, or the method
   * omitted: no kernel kill is reported. `oom`: how many times this cgroup reached its own limit and
   * the kernel had to kill for it; undefined when it cannot be read: no cause is said. */
  memoryEvents?(): { oomKill?: number; oom?: number } | undefined;
};

/** What the guard does when it fires. */
export type GuardEffects = {
  /** Returns how many processes it signalled. */
  killAgentProcesses(): number;
  clearShm(): void;
  /** The pod log. */
  log(line: string): void;
};

/** One `bash` call under the guard: `end()` when it settles, then `verdict()` — the kill text
 * when the guard fired while it ran — and `told()` once the call has returned that text to the
 * model, which puts its conversation in the kill's `told` (ADR-0062). */
export type GuardWatch = { end(): void; verdict(): string | undefined; told(): void };

/** Whose `bash` call a watch is: the conversation it runs in (ADR-0062). */
export type GuardOwner = { agent: string; instanceId: string };

/** One kill as the guard reports it, in this process's memory alone (ADR-0061): sizes written the
 * way a Size is, and `seq`, the guard's own number for it — what `onTold` names it by. A kill of
 * the guard has its `peak`: it killed every process of the Agent. A kernel kill that the guard
 * missed has `processes`, how many the kernel killed, and no peak: the guard did not read one. It
 * has no id yet: the Harness gives it one (`killId`) when it puts the kill on the streams and in
 * the pod's list (ADR-0062). The Orchestrator's `StreamedKill` and `ListedKill` are what it reads
 * of those. */
export type FiredKill = { seq: number; limit: string } & ({ peak: string } | { processes: number; cause?: KillCause });

export class MemoryGuard {
  readonly #read: CgroupRead;
  readonly #effects: GuardEffects;
  readonly #active = new Set<{ verdict?: string; seq?: number; owner?: GuardOwner }>();
  readonly #listeners = new Set<(kill: FiredKill) => void>();
  readonly #tellers = new Set<(seq: number, owner: GuardOwner) => void>();
  readonly #now: () => number;
  #seq = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** The last limit read, for a kernel kill's report. */
  #limit: number | undefined;
  /** When the guard last killed. */
  #firedAt: number | undefined;
  /** The kernel's count when last read; undefined before the first read. */
  #kernelCount: number | undefined;
  /** A rise of the kernel's count not yet reported: how many processes, when it was seen, the
   * `oom` count from before it (undefined when none was read), and the `oom` count of the last poll
   * that saw the count rise (undefined when that poll read none). */
  #kernelRise:
    | { processes: number; since: number; oomBase: number | undefined; oomSeen: number | undefined }
    | undefined;
  /** The reads of `oom` in the last `2 * FOLD_MS`, oldest first. */
  #oomReads: Array<{ at: number; oom: number }> = [];
  /** The `oom` count that the kills accounted for until now took: the count read when the guard
   * killed, when a kernel kill joined the guard's spike, or at the poll that saw a kernel kill that
   * was reported alone. A rise of `oom` up to it is one of those kills', and is not the cause of a
   * later one. It is a count and not a time: a report comes `FOLD_MS` after its kill, and an `oom`
   * read in that time can be the next kill's. */
  #oomTaken: number | undefined;

  /** `now` is a monotonic clock in ms (default `performance.now`). Each time that the guard keeps
   * is compared with another time of the same clock alone, and a step of the wall clock (NTP, a
   * WSL2 host, ADR-0068) must not join two spikes or split one. */
  constructor(read: CgroupRead, effects: GuardEffects, now: () => number = () => performance.now()) {
    this.#read = read;
    this.#effects = effects;
    this.#now = now;
  }

  /** Start polling, at the Harness's start. Only where `memory.max` is a number: no limit, no
   * guard (a host run). Returns whether the guard is on. */
  start(): boolean {
    if (this.#timer !== undefined) return true;
    if (this.#read.limit() === undefined) return false;
    this.#timer = setInterval(() => this.check(), POLL_MS);
    this.#timer.unref();
    return true;
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Watch one `bash` call, for its verdict alone — the poll does not depend on it. `owner` is the
   * conversation the call runs in, for the kill's `told`. */
  watch(owner?: GuardOwner): GuardWatch {
    const call: { verdict?: string; seq?: number; owner?: GuardOwner } = owner === undefined ? {} : { owner };
    this.#active.add(call);
    return {
      end: () => void this.#active.delete(call),
      verdict: () => call.verdict,
      // Told only when the answer reached the model: a call cut short — the container's end, a
      // restart — never told it, and its conversation stays out of `told`.
      told: () => {
        if (call.seq === undefined || call.owner === undefined) return;
        for (const teller of this.#tellers) teller(call.seq, call.owner);
      },
    };
  }

  /** Hear when a `bash` call returned a kill's verdict to its model: the kill's `seq`, and the
   * conversation it told. Returns the unsubscribe. */
  onTold(teller: (seq: number, owner: GuardOwner) => void): () => void {
    this.#tellers.add(teller);
    return () => void this.#tellers.delete(teller);
  }

  /** Hear every kill — how the conversations whose Submissions run put it on their streams, so
   * the Orchestrator keeps a workspace notice for the next Agent (ADR-0062). Returns the
   * unsubscribe. */
  onKill(listener: (kill: FiredKill) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** One poll: read, and fire when usage is near the limit; then read the kernel's count. */
  check(): void {
    const now = this.#now();
    this.#guard(now);
    this.#countKernelKills(now);
  }

  #guard(now: number): void {
    const limit = this.#read.limit();
    if (limit !== undefined) this.#limit = limit;
    const peak = this.#read.usage();
    if (limit === undefined || peak === undefined || !Number.isFinite(peak) || peak < limit * THRESHOLD) return;
    const killed = this.#effects.killAgentProcesses();
    if (killed === 0) {
      // Nothing of the Agent's runs: the memory is the Harness's own, or shm left behind. Clear
      // shm and say nothing — a log line every poll would bury the pod log.
      this.#effects.clearShm();
      return;
    }
    // Checked again: a process forked between the list and the kill escapes the first pass. A
    // second pass catches it; memory the kernel is still freeing reads below the line already.
    const after = this.#read.usage();
    if (after !== undefined && after >= limit * THRESHOLD) this.#effects.killAgentProcesses();
    // shm files outlive the processes that wrote them and stay charged to the cgroup (ADR-0060).
    this.#effects.clearShm();
    const verdict = `${MEMORY_LIMIT_KILLED} (peak ${formatBytes(peak)} of ${formatBytes(limit)}); use fewer workers or a larger Size`;
    this.#effects.log(`jr2 harness: ${verdict} — killed the Agent's processes and cleared /dev/shm (ADR-0061)`);
    this.#firedAt = now;
    const seq = ++this.#seq;
    for (const call of this.#active) {
      if (call.verdict !== undefined) continue;
      call.verdict = verdict;
      call.seq = seq;
    }
    const kill = { seq, peak: formatBytes(peak), limit: formatBytes(limit) };
    for (const listener of this.#listeners) listener(kill);
  }

  /**
   * The kernel's count of its memory kills in this cgroup (ADR-0061). The first read is the base: a
   * kill before the guard started is not this process's to report. A rise waits `FOLD_MS` for a
   * kill of the guard; a rise within `FOLD_MS` of one, before or after it, is that kill's, and is
   * not reported again. Else it is reported alone: no `bash` call gets a verdict for it, because the
   * guard cannot say whose process it was, and the call whose process died reads its exit code.
   */
  #countKernelKills(now: number): void {
    const events = this.#read.memoryEvents?.();
    const count = events?.oomKill;
    const oom = events?.oom;
    // The base of `oom` for a rise is a read of an earlier poll, by `FOLD_MS` where one is kept: the
    // kernel counts `oom` before the kill it makes for it, so a poll can see the first and not yet
    // the second. Never this poll's read: a container at its limit stalls this process, so the poll
    // that sees the kill can also be the first to see its `oom` (measured in a Kata guest: no poll
    // for 3.7 s, then `oom` 0 -> 2 and `oom_kill` 0 -> 1 in one read). And never less than the
    // count that the kills accounted for until now took: a rise of `oom` up to it is one of theirs.
    const earlier = this.#oomBefore(now - FOLD_MS);
    const oomBase =
      earlier === undefined || this.#oomTaken === undefined
        ? (earlier ?? this.#oomTaken)
        : Math.max(earlier, this.#oomTaken);
    let oomRead: number | undefined;
    if (oom !== undefined && Number.isSafeInteger(oom) && oom >= 0) {
      oomRead = oom;
      // A count that went down is a new cgroup's: nothing of it is taken.
      if (this.#oomTaken !== undefined && oom < this.#oomTaken) this.#oomTaken = undefined;
      this.#oomReads.push({ at: now, oom });
      // Keep the reads of the last 2 * FOLD_MS, and the newest read before them.
      while (this.#oomReads.length > 2 && this.#oomReads[1]!.at <= now - 2 * FOLD_MS) this.#oomReads.shift();
    }
    if (count !== undefined && Number.isSafeInteger(count) && count >= 0) {
      // A count that went down is a new cgroup's: it is the new base.
      if (this.#kernelCount !== undefined && count > this.#kernelCount) {
        const rise = this.#kernelRise;
        this.#kernelRise = {
          processes: (rise?.processes ?? 0) + (count - this.#kernelCount),
          since: rise?.since ?? now,
          oomBase: rise === undefined ? oomBase : rise.oomBase,
          // The kernel counts `oom` before its kill, so the read that sees the kill holds its `oom`.
          oomSeen: oomRead,
        };
      }
      this.#kernelCount = count;
    }
    // A kill of the guard at this poll: each `oom` read until now is its spike's.
    if (this.#firedAt === now) this.#takeOom(this.#oomReads.at(-1)?.oom);
    const rise = this.#kernelRise;
    if (rise === undefined) return;
    if (this.#firedAt !== undefined && Math.abs(rise.since - this.#firedAt) <= FOLD_MS) {
      this.#kernelRise = undefined;
      this.#takeOom(this.#oomReads.at(-1)?.oom);
      return;
    }
    if (now - rise.since < FOLD_MS || this.#limit === undefined) return;
    this.#kernelRise = undefined;
    // The count at the poll that saw the kill, not this poll's: an `oom` read since then can be the
    // next kill's, which the kernel has counted and not yet made.
    this.#takeOom(rise.oomSeen);
    const processes = Math.min(rise.processes, MAX_KILLED_PROCESSES);
    const oomNow = this.#oomReads.at(-1)?.oom;
    const cause = causeOf(
      rise.processes,
      rise.oomBase === undefined || oomNow === undefined ? undefined : oomNow - rise.oomBase,
    );
    const why =
      cause === "limit"
        ? "at its limit (oom rose with oom_kill in memory.events)"
        : cause === "sandbox"
          ? "below its limit: the Sandbox ran out of memory (oom_kill rose in memory.events, oom did not)"
          : "and it cannot tell whether at its limit (oom_kill in memory.events)";
    this.#effects.log(
      `jr2 harness: the kernel killed ${processes === 1 ? "one process" : `${processes} processes`} of this ` +
        `container for memory ${why}, limit ${formatBytes(this.#limit)}; the guard did not act first, and it ` +
        "cannot say which process (ADR-0061)",
    );
    const kill = {
      seq: ++this.#seq,
      limit: formatBytes(this.#limit),
      processes,
      ...(cause === undefined ? {} : { cause }),
    };
    for (const listener of this.#listeners) listener(kill);
  }

  /** Count `oom` up to `count` as taken by a kill that is accounted for. */
  #takeOom(count: number | undefined): void {
    if (count === undefined) return;
    this.#oomTaken = this.#oomTaken === undefined ? count : Math.max(this.#oomTaken, count);
  }

  /** The `oom` count of an earlier poll, as last read at or before `at`; the oldest read kept when
   * none is that old. Undefined when no read was kept. */
  #oomBefore(at: number): number | undefined {
    let found = this.#oomReads[0]?.oom;
    for (const read of this.#oomReads) if (read.at <= at) found = read.oom;
    return found;
  }
}

/**
 * Why the kernel killed `kills` processes, from the rise of the container's `oom` count over the
 * same time (ADR-0061). No rise: no kill was for the container's own limit, so each was for memory
 * outside it (`sandbox`). A rise of at least one for each kill: the container was at its limit
 * (`limit`). A smaller rise, or none read: jr2 cannot tell, and says no cause.
 */
export function causeOf(kills: number, oomRise: number | undefined): KillCause | undefined {
  if (oomRise === undefined || oomRise < 0) return undefined;
  if (oomRise === 0) return "sandbox";
  return oomRise >= kills ? "limit" : undefined;
}

/**
 * The guard for this process's own cgroup (cgroup v2, read-only at `/sys/fs/cgroup`). With a
 * domain (ADR-0076), its spawner is spared — the processes it started are not — and `/dev/shm` is
 * emptied by a process of the domain (`clearShmInDomain`).
 */
export function podMemoryGuard(children?: ChildPolicy): MemoryGuard {
  return new MemoryGuard(cgroupReader(), {
    killAgentProcesses: () => killAgentProcesses(CGROUP, children?.spawner.pid),
    clearShm: () => (children ? void clearShmInDomain(children) : clearShm()),
    log: (line) => console.error(line),
  });
}

const CGROUP = "/sys/fs/cgroup";

/** The cgroup's memory files. Read synchronously: a cgroupfs read is microseconds, and the poll
 * must not queue behind the event loop's other work. */
export function cgroupReader(root = CGROUP): CgroupRead {
  return {
    limit: () => {
      const raw = readOr(join(root, "memory.max"))?.trim();
      if (raw === undefined || raw === "max") return undefined;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    },
    memoryEvents: () => {
      const events = readOr(join(root, "memory.events"));
      if (events === undefined) return undefined;
      const count = (key: string): number | undefined => {
        const line = events.split("\n").find((l) => l.startsWith(`${key} `));
        if (line === undefined) return undefined;
        // Digits alone: `Number("")` is 0, and a line with no number would read as a count of 0,
        // which the guard takes as a new cgroup's base, and the next read as a rise of each kill.
        const text = line.slice(key.length + 1).trim();
        const n = Number(text);
        return /^\d+$/.test(text) && Number.isSafeInteger(n) ? n : undefined;
      };
      const oomKill = count("oom_kill");
      const oom = count("oom");
      return {
        ...(oomKill === undefined ? {} : { oomKill }),
        ...(oom === undefined ? {} : { oom }),
      };
    },
    usage: () => {
      const stat = readOr(join(root, "memory.stat"));
      if (stat === undefined) return undefined;
      let anon: number | undefined;
      let shmem: number | undefined;
      for (const line of stat.split("\n")) {
        const [key, value] = line.split(" ");
        if (key === "anon") anon = Number(value);
        else if (key === "shmem") shmem = Number(value);
      }
      return anon === undefined && shmem === undefined ? undefined : (anon ?? 0) + (shmem ?? 0);
    },
  };
}

/** The Agent's processes (ADR-0061): every process in the container's cgroup except PID 1 — tini,
 * whose reaping keeps a killed tree from leaving zombies — the Harness itself, and `spare` (the
 * spawner, ADR-0076, which every later call needs; the processes it started are not spared). */
export function agentPids(root = CGROUP, spare?: number): number[] {
  const procs = readOr(join(root, "cgroup.procs")) ?? "";
  return procs
    .split("\n")
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== spare);
}

function killAgentProcesses(root = CGROUP, spare?: number): number {
  let killed = 0;
  for (const pid of agentPids(root, spare)) {
    try {
      process.kill(pid, "SIGKILL");
      killed++;
    } catch {
      // Gone already — it exited between the list and the kill.
    }
  }
  return killed;
}

/** Empty `/dev/shm`, keeping the directory (the pod's memory-backed emptyDir, ADR-0060). Absent
 * or unreadable is not an error: the guard and the start both call this best-effort. */
export function clearShm(dir = "/dev/shm"): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    try {
      rmSync(join(dir, entry), { recursive: true, force: true });
    } catch {
      // Another uid's file (a User Container's, ADR-0005): not ours to free.
    }
  }
}

/** `clearShm`, as a program: node runs it with the folder as its one argument. */
const CLEAR_SHM = `
const { readdirSync, rmSync } = require("node:fs");
const dir = process.argv[1];
let entries = [];
try { entries = readdirSync(dir); } catch { process.exit(0); }
for (const entry of entries) {
  try { rmSync(require("node:path").join(dir, entry), { recursive: true, force: true }); } catch {}
}
`;

/**
 * Empty `/dev/shm` in the domain (ADR-0076). The domain writes `/dev/shm`, so it can put a link in
 * place of a folder there while a removal walks it: a removal by the Harness would then follow the
 * link into `/run/jr2`. A process of the domain can follow it only where the domain reaches. The
 * program is this process's own node, which every Sandbox holds on the runtime volume.
 */
export async function clearShmInDomain(children: ChildPolicy, dir = "/dev/shm"): Promise<void> {
  const r = await runIn(children, [process.execPath, "-e", CLEAR_SHM, dir], { cwd: "/", timeoutMs: 60_000 });
  if (r.error !== undefined) console.error(`jr2 harness: /dev/shm was not emptied: ${r.error.message.trim()}`);
}

/** A byte count the way a Size is written: `2Gi`, `1.9Gi`, `512Mi`. */
export function formatBytes(bytes: number): string {
  const gi = bytes / 1024 ** 3;
  if (gi >= 1) return `${Number(gi.toFixed(1))}Gi`;
  return `${Math.round(bytes / 1024 ** 2)}Mi`;
}

function readOr(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
