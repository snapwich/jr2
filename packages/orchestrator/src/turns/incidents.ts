// The Incidents of a run, and the figures of its Workspaces (ADR-0087): plain data that the run's
// record keeps and saves in its blob as JSON, and the pure logic over it.
//
// An Incident is something that went wrong under a run and that a person can want to diagnose,
// whether or not it ended the run. Each one has a key, made from what witnessed it (`incidentKey`),
// so a second witness, a replay of a stream or a restore adds nothing: `addIncident` says whether
// the key was new, and only a new key prints its `jr2.incident` line (`incidentLine`).
//
// The figures of a Workspace are what its Harness reports (`WorkspaceReport`), folded into one
// entry for each Sandbox (`foldReport`). `runView` gives what `RunStatus` shows: no keys, no boots.
//
// Each function takes the saved value as it is, or `undefined` for a run (or an older blob) that
// has none, and gives a new value. No function changes its input.

import { logLine, type LogPair } from "@jr2/agent-protocol/log-line";
import { traceIdOf } from "./trace-id.ts";
import type { KillCause, KilledProcess, PodMemoryKill, WorkspaceReport } from "@jr2/agent-protocol/wire";

/** Each kind of Incident. */
export const INCIDENT_KINDS = [
  "memory-kill",
  "kernel-kill",
  "sandbox-lost",
  "sandbox-replaced",
  "harness-restart",
  "runaway",
  "provider-error",
  "orchestrator-restart",
] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];

/** Where and when an Incident happened: `at` an ISO time; `workspace` the Workspace's name, `agent`
 * the Agent's, and `instanceId` the conversation's Instance ID, when the witness can tell. */
type Where = { at: string; workspace?: string; agent?: string; instanceId?: string };

/** One Incident, as the run's record keeps it and `RunStatus` shows it. The facts of each kind:
 * - `memory-kill`: the guard killed the Agent's processes; its own `peak` and `limit`, and the
 *   processes that held the most memory (`top`, largest first).
 * - `kernel-kill`: the kernel killed; the `processes` that the guard counted and their `cause`, or
 *   the container's end (`reason`, `exitCode`, and `limit` when the end was `OOMKilled`).
 * - `sandbox-lost`: the Sandbox is gone; `reason` is jr2's word for how.
 * - `sandbox-replaced`: the operator makes the Sandbox again, because its first pod never started
 *   (ADR-0021); `message` is the operator's words, which name that pod and its node.
 * - `harness-restart`: a Harness restarted under a Turn; `harness: "instance"` for the Instance
 *   Harness, or the Custodian's end (`reason`, `exitCode`).
 * - `runaway`: a Turn was a Runaway; `reroll` says whether the Agent may try again.
 * - `provider-error`: a Turn failed on its model provider; `limit` says whether it was provider
 *   pressure.
 * - `orchestrator-restart`: the Orchestrator restarted under the run.
 */
export type Incident = Where &
  (
    | { kind: "memory-kill"; peak?: string; limit?: string; top?: KilledProcess[] }
    | { kind: "kernel-kill"; processes?: number; cause?: KillCause; limit?: string; reason?: string; exitCode?: number }
    | { kind: "sandbox-lost"; reason: string; message?: string }
    | { kind: "sandbox-replaced"; message: string }
    | { kind: "harness-restart"; harness?: "instance"; reason?: string; exitCode?: number }
    | { kind: "runaway"; reroll: boolean; message?: string }
    | { kind: "provider-error"; limit: boolean; message?: string }
    | { kind: "orchestrator-restart" }
  );

/** The figures of one Workspace's Sandbox, as `RunStatus` shows them. `sandboxUid` is the
 * Sandbox pod's UID, so a Workspace that is made again under the same name has a second entry. `at`
 * is the time of the last report. `final` when the figures came from the read before the delete. */
export type WorkspaceFigures = {
  workspace: string;
  sandboxUid?: string;
  at: string;
  peakBytes?: number;
  containerLimitBytes?: number;
  egressRefusals?: number;
  dnsRefusals?: number;
  dialGuardRefusals?: number;
  final?: true;
};

/** The counts of refusals of one start of `proxy` (`boot`). */
export type BootCounts = { boot: string; egress: number; dns: number; dialGuard: number };

/** The Incidents of a run, as its blob saves them: `kept`, the newest, in the order that they were
 * recorded, each with its key; `keys`, the keys of the Incidents that the bound dropped, in the
 * order that they were dropped, so a later witness of one adds nothing; `dropped`, the count of the
 * dropped Incidents by kind; `restarts`, the highest restart of each Custodian pod (by its UID) that
 * the record holds, so a watch that tells a Custodian's restarts again from 1 adds nothing, also
 * after their keys are gone from `keys`. */
export type IncidentRecord = {
  kept: (Incident & { key: string })[];
  keys?: string[];
  dropped?: Partial<Record<IncidentKind, number>>;
  restarts?: Record<string, number>;
};

/** The figures of one Sandbox, as the blob saves them: also the counts of each start of `proxy`
 * (`boots`, oldest first) and the boots that were folded into a later one (`folded`). */
export type WorkspaceEntry = WorkspaceFigures & { boots?: BootCounts[]; folded?: string[] };

/** The most Incidents that one run keeps. Past it, the first recorded is dropped. */
export const MAX_INCIDENTS = 50;
/** The most keys of dropped Incidents that one run keeps. */
export const MAX_DROPPED_KEYS = 200;
/** The most Custodian pods whose highest restart one run keeps. Past it, the oldest is forgotten. */
export const MAX_RESTART_MARKS = 50;
/** The most Sandboxes whose figures one run keeps. Past it, the oldest entry is dropped. */
export const MAX_WORKSPACES = 50;
/** The most starts of `proxy` whose counts one entry keeps apart. Past it, the oldest is folded
 * into the next one. */
export const MAX_BOOTS = 8;
/** The most folded boots that one entry names. A report of a new boot that would fold one more is
 * not counted. */
export const MAX_FOLDED = 64;
/** The most bytes of a text fact (`reason`, `message`) that the record keeps: it is data of a
 * Sandbox, a provider or the cluster. */
export const MAX_INCIDENT_TEXT = 1024;

/** The key of an Incident, from what witnessed it. The same Incident has the same key from each
 * witness. */
export const incidentKey = {
  /** A kill of the guard, by the Sandbox pod's UID and the kill's id. */
  memoryKill: (sandboxUid: string, killId: string) => `guard:${sandboxUid}:${killId}`,
  /** A kernel kill, by the Sandbox pod's UID and the time its container finished. */
  kernelKill: (sandboxUid: string, finishedAt: string) => `kernel:${sandboxUid}:${finishedAt}`,
  /** A lost Sandbox, by its pod's UID, or its object's UID when no pod was seen. */
  sandboxLost: (uid: string) => `lost:${uid}`,
  /** A Sandbox that is made again, by the UID of its pod that never started. */
  sandboxReplaced: (podUid: string) => `replaced:${podUid}`,
  /** The `n`th restart of a Sandbox's Custodian, by the Custodian pod's UID. */
  harnessRestart: (custodianUid: string, n: number) => `restart:${custodianUid}:${n}`,
  /** A restart of the Instance Harness, by the new Harness's `boot`, or by the Submission it cut
   * when the Settlement has no `boot`. */
  instanceRestart: (bootOrSubmissionId: string) => `restart:instance:${bootOrSubmissionId}`,
  /** A Runaway, by its Submission. */
  runaway: (submissionId: string) => `runaway:${submissionId}`,
  /** A provider error, by its Submission. */
  providerError: (submissionId: string) => `provider:${submissionId}`,
  /** A restart of the Orchestrator, by the boot of the new Orchestrator. */
  orchestratorRestart: (bootId: string) => `restart:orchestrator:${bootId}`,
};

/** The Incident of one kill in the list of a Sandbox's pod (`GET /memory-kills`), with its key: a
 * kill of the guard is a `memory-kill`, and a kernel kill that the guard counted is a `kernel-kill`.
 * `agent` is the first Agent that the kill's `told` names. */
export function killIncident(
  sandboxUid: string,
  kill: PodMemoryKill,
  workspace?: string,
): { key: string; incident: Incident } {
  const agent = kill.told[0]?.agent;
  const where = { at: kill.at, ...(workspace !== undefined ? { workspace } : {}), ...(agent ? { agent } : {}) };
  if (kill.processes !== undefined) {
    return {
      key: incidentKey.kernelKill(sandboxUid, kill.at),
      incident: {
        ...where,
        kind: "kernel-kill",
        processes: kill.processes,
        ...(kill.cause ? { cause: kill.cause } : {}),
      },
    };
  }
  return {
    key: incidentKey.memoryKill(sandboxUid, kill.id),
    incident: {
      ...where,
      kind: "memory-kill",
      ...(kill.peak !== undefined ? { peak: kill.peak } : {}),
      ...(kill.limit !== undefined ? { limit: kill.limit } : {}),
      ...(kill.top?.length ? { top: kill.top } : {}),
    },
  };
}

/** The `kernel-kill` of the last end of a Sandbox's own container, with its key, or undefined for
 * an end that is not a kill or has no time. `OOMKilled` is the kernel at the container's limit;
 * `Error` with exit 137 is a SIGKILL that can come from the Workspace's own code, so it has no
 * `cause`. `limit` is the caller's, when it knows it. */
export function containerEndIncident(
  sandboxUid: string,
  end: { reason?: string; exitCode?: number; finishedAt?: string },
  workspace?: string,
  limit?: string,
): { key: string; incident: Incident } | undefined {
  if (end.finishedAt === undefined) return undefined;
  const oom = end.reason === "OOMKilled";
  if (!oom && !(end.reason === "Error" && end.exitCode === 137)) return undefined;
  return {
    key: incidentKey.kernelKill(sandboxUid, end.finishedAt),
    incident: {
      at: end.finishedAt,
      ...(workspace !== undefined ? { workspace } : {}),
      kind: "kernel-kill",
      ...(oom ? { cause: "limit" as const } : {}),
      ...(oom && limit !== undefined ? { limit } : {}),
      reason: end.reason!,
      ...(end.exitCode !== undefined ? { exitCode: end.exitCode } : {}),
    },
  };
}

/** The `harness-restart` Incidents of a Sandbox's Custodian, with their keys: one for each restart
 * of its `harness` container, from 1 to `restartCount` (a new pod counts from 0), and at most the
 * last `MAX_INCIDENTS`. Only the last one has the container's last end (`reason`, `exitCode`), and
 * its `at` is that end's `finishedAt`; each other `at` is `now`. */
export function restartIncidents(
  custodianUid: string,
  restarts: { restartCount: number; lastTerminated?: { reason?: string; exitCode?: number; finishedAt?: string } },
  now: string,
  workspace?: string,
): Array<{ key: string; incident: Incident }> {
  const count = restarts.restartCount;
  if (!Number.isSafeInteger(count) || count < 1) return [];
  const end = restarts.lastTerminated;
  const out: Array<{ key: string; incident: Incident }> = [];
  for (let n = Math.max(1, count - MAX_INCIDENTS + 1); n <= count; n++) {
    const last = n === count;
    out.push({
      key: incidentKey.harnessRestart(custodianUid, n),
      incident: {
        at: last && end?.finishedAt !== undefined ? end.finishedAt : now,
        ...(workspace !== undefined ? { workspace } : {}),
        kind: "harness-restart",
        ...(last && end?.reason !== undefined ? { reason: end.reason } : {}),
        ...(last && end?.exitCode !== undefined ? { exitCode: end.exitCode } : {}),
      },
    });
  }
  return out;
}

/** Adds `incident` under `key` when the key is new. `added` is false when the run has the key
 * already, kept or dropped. Then a kept Incident gets each fact that it does not have and that
 * `incident` has (`filled`), so a later witness can name the Agent that a first witness could not;
 * a fact that the kept Incident has does not change. At `MAX_INCIDENTS`, the oldest kept Incident is
 * dropped: its kind is counted in `dropped` and its key goes to `keys`. */
export function addIncident(
  record: IncidentRecord | undefined,
  key: string,
  incident: Incident,
): { record: IncidentRecord; added: boolean; filled: boolean } {
  const now = record ?? { kept: [] };
  const at = now.kept.findIndex((i) => i.key === key);
  if (at >= 0) {
    const was = now.kept[at]!;
    if (was.kind !== incident.kind) return { record: now, added: false, filled: false };
    const more = Object.fromEntries(
      Object.entries(bounded(incident)).filter(([k, v]) => v !== undefined && !(k in was)),
    );
    if (Object.keys(more).length === 0) return { record: now, added: false, filled: false };
    const kept = now.kept.map((i, n) => (n === at ? ({ ...was, ...more } as Incident & { key: string }) : i));
    return { record: { ...now, kept }, added: false, filled: true };
  }
  if (now.keys?.includes(key)) return { record: now, added: false, filled: false };
  const restart = custodianRestart(key, incident);
  if (restart && (now.restarts?.[restart.uid] ?? 0) >= restart.n) return { record: now, added: false, filled: false };
  let kept = [...now.kept, { ...bounded(incident), key }];
  let keys = now.keys;
  let dropped = now.dropped;
  if (kept.length > MAX_INCIDENTS) {
    const out = kept.slice(0, kept.length - MAX_INCIDENTS);
    kept = kept.slice(-MAX_INCIDENTS);
    keys = [...(keys ?? []), ...out.map((i) => i.key)].slice(-MAX_DROPPED_KEYS);
    dropped = { ...dropped };
    for (const i of out) dropped[i.kind] = (dropped[i.kind] ?? 0) + 1;
  }
  let restarts = now.restarts;
  if (restart) {
    const { [restart.uid]: _was, ...others } = restarts ?? {};
    const marks = Object.entries({ ...others, [restart.uid]: restart.n });
    restarts = Object.fromEntries(marks.slice(-MAX_RESTART_MARKS));
  }
  return {
    record: {
      kept,
      ...(keys ? { keys } : {}),
      ...(dropped ? { dropped } : {}),
      ...(restarts ? { restarts } : {}),
    },
    added: true,
    filled: false,
  };
}

/** The Custodian pod's UID and the restart's number of a `harness-restart` of a Sandbox's Custodian
 * (`incidentKey.harnessRestart`), or undefined for any other Incident. */
function custodianRestart(key: string, incident: Incident): { uid: string; n: number } | undefined {
  if (incident.kind !== "harness-restart" || incident.harness !== undefined) return undefined;
  const match = /^restart:(.+):([1-9][0-9]*)$/.exec(key);
  if (!match) return undefined;
  const n = Number(match[2]);
  return Number.isSafeInteger(n) ? { uid: match[1]!, n } : undefined;
}

/** The count of the Incidents that the record holds, with the ones that the bound dropped. */
export function incidentCount(record: IncidentRecord | undefined): number {
  if (record === undefined) return 0;
  return record.kept.length + Object.values(record.dropped ?? {}).reduce((sum, n) => sum + n, 0);
}

/** The Incident with each text fact cut to `MAX_INCIDENT_TEXT` bytes. */
function bounded(incident: Incident): Incident {
  const out = { ...incident } as Incident & { reason?: string; message?: string };
  if (typeof out.reason === "string") out.reason = cutText(out.reason, MAX_INCIDENT_TEXT);
  if (typeof out.message === "string") out.message = cutText(out.message, MAX_INCIDENT_TEXT);
  return out;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `text` cut to at most `max` bytes of UTF-8, at a code point. */
function cutText(text: string, max: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end));
}

/** Folds one `report` of a Workspace's Harness into the entry of its Sandbox (`workspace` and
 * `sandboxUid`), and makes the entry when the run has none. The peak is the largest reported. The
 * refusal counts are the largest of each `boot` of `proxy`, and their sum over the boots. Past
 * `MAX_BOOTS` boots, the oldest boot's counts are added to the next one's, and its id goes to
 * `folded`; a report of a folded boot, or of a new boot that would fold one past `MAX_FOLDED`, is not
 * counted, so a count is never counted twice (it can be too low). `final` marks figures of the read before the
 * delete. At `MAX_WORKSPACES`, the oldest entry is dropped. */
export function foldReport(
  entries: WorkspaceEntry[] | undefined,
  where: { workspace: string; sandboxUid?: string },
  report: WorkspaceReport,
  opts: { final?: boolean } = {},
): WorkspaceEntry[] {
  const list = entries ?? [];
  const at = list.findIndex((e) => e.workspace === where.workspace && e.sandboxUid === where.sandboxUid);
  const old: WorkspaceEntry | undefined = list[at];
  const entry: WorkspaceEntry = {
    ...old,
    workspace: where.workspace,
    ...(where.sandboxUid !== undefined ? { sandboxUid: where.sandboxUid } : {}),
    at: report.at,
  };
  const memory = report.memory;
  if (memory) {
    entry.peakBytes = Math.max(old?.peakBytes ?? 0, memory.peakBytes);
    if (memory.containerLimitBytes !== undefined) entry.containerLimitBytes = memory.containerLimitBytes;
  }
  const refusals = report.refusals;
  if (refusals) {
    const counted = foldBoot(old?.boots ?? [], old?.folded ?? [], refusals);
    if (counted) {
      entry.boots = counted.boots;
      if (counted.folded.length > 0) entry.folded = counted.folded;
      entry.egressRefusals = sum(counted.boots, "egress");
      entry.dnsRefusals = sum(counted.boots, "dns");
      entry.dialGuardRefusals = sum(counted.boots, "dialGuard");
    }
  }
  if (opts.final) entry.final = true;
  if (at >= 0) return list.map((e, i) => (i === at ? entry : e));
  return [...list, entry].slice(-MAX_WORKSPACES);
}

/** The refusals of each reason that a Custodian counted. */
export type RefusalCounts = { egress: number; dns: number; dialGuard: number };

/** How many more refusals `report` gives than the record `entries` holds before it is folded in
 * (`foldReport`), each 0 or more. A report is a running count of one boot of `proxy`, so the growth
 * of a reason is the report's count less the largest count of that boot in any entry of the same
 * Workspace: a second entry of one Sandbox (a report with no `sandboxUid`, then one with it) gives
 * no second count. A report that `foldReport` does not count, and a boot that an entry of the same
 * Workspace folded, give 0. So does a report of a Workspace that has no entry while the list is
 * full ({@link MAX_WORKSPACES}): its entry may be one that the list dropped, whose count was
 * counted. So past that bound, the first report of a Sandbox counts nothing, and its later
 * reports count their growth. */
export function refusalsAdded(
  entries: WorkspaceEntry[] | undefined,
  where: { workspace: string; sandboxUid?: string },
  report: WorkspaceReport,
): RefusalCounts {
  const none: RefusalCounts = { egress: 0, dns: 0, dialGuard: 0 };
  const counts = report.refusals;
  if (!counts) return none;
  const list = entries ?? [];
  const target = list.find((e) => e.workspace === where.workspace && e.sandboxUid === where.sandboxUid);
  if (!foldBoot(target?.boots ?? [], target?.folded ?? [], counts)) return none;
  const same = list.filter((e) => e.workspace === where.workspace);
  // A full list may have dropped this Workspace's entry (`foldReport`): its running count may
  // be counted already, and a count must never be too high. Its next report counts the growth.
  if (same.length === 0 && list.length >= MAX_WORKSPACES) return none;
  if (same.some((e) => e.folded?.includes(counts.boot))) return none;
  const growth = (key: keyof RefusalCounts) => {
    const most = Math.max(0, ...same.map((e) => e.boots?.find((b) => b.boot === counts.boot)?.[key] ?? 0));
    return Math.max(0, counts[key] - most);
  };
  return { egress: growth("egress"), dns: growth("dns"), dialGuard: growth("dialGuard") };
}

/** The peak memory of a Sandbox as a part of the limit of the Sandbox Image's container, or
 * undefined when the figures do not have both or the limit is not above 0. */
export function peakRatio(figures: WorkspaceFigures | undefined): number | undefined {
  const peak = figures?.peakBytes;
  const limit = figures?.containerLimitBytes;
  if (peak === undefined || limit === undefined || !(limit > 0)) return undefined;
  return peak / limit;
}

/** The boots with `counts` folded in, or undefined when the report is not counted. */
function foldBoot(
  boots: BootCounts[],
  folded: string[],
  counts: BootCounts,
): { boots: BootCounts[]; folded: string[] } | undefined {
  if (folded.includes(counts.boot)) return undefined;
  const at = boots.findIndex((b) => b.boot === counts.boot);
  if (at >= 0) {
    const was = boots[at]!;
    const now = {
      boot: was.boot,
      egress: Math.max(was.egress, counts.egress),
      dns: Math.max(was.dns, counts.dns),
      dialGuard: Math.max(was.dialGuard, counts.dialGuard),
    };
    return { boots: boots.map((b, i) => (i === at ? now : b)), folded };
  }
  if (boots.length >= MAX_BOOTS && folded.length >= MAX_FOLDED) return undefined;
  const { boot, egress, dns, dialGuard } = counts;
  let next = [...boots, { boot, egress, dns, dialGuard }];
  let names = folded;
  if (next.length > MAX_BOOTS) {
    const [oldest, into, ...rest] = next as [BootCounts, BootCounts, ...BootCounts[]];
    next = [
      {
        boot: into.boot,
        egress: oldest.egress + into.egress,
        dns: oldest.dns + into.dns,
        dialGuard: oldest.dialGuard + into.dialGuard,
      },
      ...rest,
    ];
    names = [...folded, oldest.boot];
  }
  return { boots: next, folded: names };
}

const sum = (boots: BootCounts[], key: "egress" | "dns" | "dialGuard") => boots.reduce((n, b) => n + b[key], 0);

/** What `RunStatus` shows of a run's Incidents and figures: no keys, no boots, and no field for
 * what the run has none of. */
export function runView(
  record: IncidentRecord | undefined,
  entries: WorkspaceEntry[] | undefined,
): {
  incidents?: Incident[];
  incidentsDropped?: Partial<Record<IncidentKind, number>>;
  workspaces?: WorkspaceFigures[];
} {
  const incidents = record?.kept.map(({ key: _key, ...incident }) => incident as Incident) ?? [];
  const dropped = record?.dropped && Object.keys(record.dropped).length > 0 ? record.dropped : undefined;
  const workspaces = (entries ?? []).map(({ boots: _boots, folded: _folded, ...figures }) => figures);
  return {
    ...(incidents.length > 0 ? { incidents } : {}),
    ...(dropped ? { incidentsDropped: { ...dropped } } : {}),
    ...(workspaces.length > 0 ? { workspaces } : {}),
  };
}

/** The `jr2.incident` line of `incident` in the run `run` of the Workflow `workflow`:
 * `jr2.incident level=warn kind= run= trace_id= workflow= at= [workspace=] [agent=] <facts> [cut=] [msg=]`.
 * `level=warn` is on this line only: a log store reads the level of a line with no `level=` from a
 * search for level words, and an Incident is a warning: a fact of the run's world that jr2 handled.
 * `trace_id` is the id of the run's trace (`traceIdOf`). */
export function incidentLine(incident: Incident, run: { runId: string; workflow: string }): string {
  const head: LogPair[] = [
    ["level", "warn"],
    ["kind", incident.kind],
    ["run", run.runId],
    ["trace_id", traceIdOf(run.runId)],
    ["workflow", run.workflow],
    ["at", incident.at],
    ["workspace", incident.workspace],
    ["agent", incident.agent],
  ];
  return logLine("incident", [...head, ...facts(incident)]);
}

const flag = (b: boolean) => (b ? 1 : 0);

function facts(incident: Incident): LogPair[] {
  switch (incident.kind) {
    case "memory-kill":
      return [
        ["peak", incident.peak],
        ["limit", incident.limit],
        ...(incident.top ?? []).map((p, i): LogPair => [`top${i + 1}`, `${p.name}:${p.bytes}`]),
      ];
    case "kernel-kill":
      return [
        ["processes", incident.processes],
        ["cause", incident.cause],
        ["limit", incident.limit],
        ["reason", incident.reason],
        ["exit", incident.exitCode],
      ];
    case "sandbox-lost":
      return [
        ["reason", incident.reason],
        ["msg", incident.message],
      ];
    case "sandbox-replaced":
      return [["msg", incident.message]];
    case "harness-restart":
      return [
        ["harness", incident.harness],
        ["reason", incident.reason],
        ["exit", incident.exitCode],
      ];
    case "runaway":
      return [
        ["reroll", flag(incident.reroll)],
        ["msg", incident.message],
      ];
    case "provider-error":
      return [
        ["limit", flag(incident.limit)],
        ["msg", incident.message],
      ];
    case "orchestrator-restart":
      return [];
  }
}

/** Prints the `jr2.incident` line of a new Incident, where the Orchestrator's other run lines go
 * (stderr). `print` is for a test. */
export function printIncident(
  incident: Incident,
  run: { runId: string; workflow: string },
  print: (line: string) => void = (line) => console.error(line),
): void {
  print(incidentLine(incident, run));
}
