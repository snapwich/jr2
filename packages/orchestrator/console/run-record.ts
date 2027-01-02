// The record of a run, as the Console's run page shows it (ADR-0087, ADR-0032): its Usage, its
// Incidents, its Workspaces' figures, and its steps in time order. Pure, with no DOM and no fetch, so
// the test suite reads it as it reads store.ts.
//
// Each name and text of the record is data of the run, a Sandbox, a provider or the cluster: it goes
// through `shownText` and is shown as a text node. No function here throws on data that is out of its
// shape.

import { turnEnd, type ConversationRow } from "./conversation.ts";
import type {
  EffectView,
  FunctionView,
  IncidentView,
  ModelUsageView,
  ProgramView,
  RunRecordView,
  Store,
  UsageView,
  WorkspaceFiguresView,
} from "./store.ts";

/** The most characters of one name or text that a line of the record shows. */
const SHOWN_TEXT = 300;

/** A name or text of the run's record, safe to show: a string cut to `max` characters, with each
 *  control character, line separator and direction override as U+FFFD, so it cannot reorder what
 *  the page shows. The same replacement as `shownText` of `jr2 status`. A value that is not a string
 *  is `?`. */
export function shownText(v: unknown, max = SHOWN_TEXT): string {
  if (typeof v !== "string") return "?";
  const cut = [...v].slice(0, max).join("");
  return cut.replace(UNSAFE, "\ufffd") + (cut.length < v.length ? "…" : "");
}

const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** The code of a function, safe to show by the rule of {@link shownText}, with its lines and its tabs. The indent of its
 *  file is taken off: its first line starts at the function, and the others at the margin. */
export function shownCode(text: string): string {
  const [first = "", ...rest] = text.split(/\r?\n/);
  const indents = rest.filter((l) => l.trim() !== "").map((l) => /^[ \t]*/.exec(l)![0].length);
  const off = indents.length ? Math.min(...indents) : 0;
  return [first, ...rest.map((l) => l.slice(off))]
    .join("\n")
    .replace(UNSAFE, (c) => (c === "\n" || c === "\t" ? c : "\ufffd"));
}

/** A byte count as a Size is written: `1.9Gi`, `512Mi`. A value that is not a finite number of 0
 *  or more is `?`. */
export function memorySize(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "?";
  const gi = bytes / 2 ** 30;
  if (gi >= 1) return `${Math.round(gi * 10) / 10}Gi`;
  return `${Math.round(bytes / 2 ** 20)}Mi`;
}

/** A count of the record, as a whole number with all its digits (no exponent), or `?`. */
export const count = (n: unknown): string =>
  typeof n === "number" && Number.isFinite(n) ? BigInt(Math.trunc(n)).toString() : "?";

/** A count of the record with its noun: the singular for 1, else the plural. */
const counted = (n: unknown, one: string, many: string): string => {
  const shown = count(n);
  return `${shown} ${shown === "1" ? one : many}`;
};

/** A cost in US dollars as `jr2 status` prints it: `$` and 4 decimals (`$0.0005`), a half rounded
 *  up. A cost above 0 that rounds to 0 is `<$0.0001`. A value that is not a finite number of 0 or
 *  more is `$?`. */
export function money(cost: unknown): string {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return "$?";
  // A cost is a sum of floats: 0.00045 is a little below 4.5 ten-thousandths. The step to 15
  // significant digits removes that error before the round, so a half rounds up.
  const tenThousandths = Math.round(Number((cost * 1e4).toPrecision(15)));
  if (cost > 0 && tenThousandths === 0) return "<$0.0001";
  // The text comes from the whole number of ten-thousandths, with no division: a division adds
  // float noise, and `toFixed` writes an exponent from 1e21.
  const digits = BigInt(tenThousandths).toString().padStart(5, "0");
  return `$${digits.slice(0, -4)}.${digits.slice(-4)}`;
}

/** A count of tokens, with its thousands apart: `54,389`. */
const tokens = (n: unknown): string =>
  typeof n === "number" && Number.isFinite(n) ? BigInt(Math.trunc(n)).toLocaleString("en-US") : "?";

/** The tokens and the cost of one part of a run's Usage, one text for each row of the page. */
type UsageFigures = { tokens: string; cache: string; cost: string };

/** When the Usage is not complete the cost is a lower bound: `at least $<cost>`, or `more than $0`
 *  for a cost above 0 that rounds to 0. */
function usageFigures(u: Partial<ModelUsageView>, complete = true): UsageFigures {
  const shown = money(u.cost);
  return {
    tokens: `${tokens(u.input)} in, ${tokens(u.output)} out`,
    cache: `${tokens(u.cacheRead)} read, ${tokens(u.cacheWrite)} written`,
    cost: complete ? shown : shown === "<$0.0001" ? "more than $0" : `at least ${shown}`,
  };
}

/** A value of the record that is an object, or undefined. */
function objectOf<T>(v: unknown): T | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as T) : undefined;
}

/** The objects of a list of the record; none when it is not a list. */
function objectsOf<T>(v: unknown): T[] {
  return Array.isArray(v) ? v.filter((x): x is T => objectOf<T>(x) !== undefined) : [];
}

/** The Usage of one Agent with one model. */
export type ModelUsageLine = UsageFigures & { model: string; submissions: string };

/** A run's Usage as the page shows it (ADR-0087): the sum of the run; `why`, while the Usage is not
 *  complete and so a lower bound (`2 Submissions not known`, or, when no Submission is not known,
 *  `a Settlement is not read yet`); then each Agent with its models, in the order of the record; then
 *  the Usage past the bound of the rows. */
export function usageView(raw: unknown):
  | (UsageFigures & {
      why: string | null;
      agents: Array<{ agent: string; models: ModelUsageLine[] }>;
      rest: (UsageFigures & { submissions: string }) | null;
    })
  | null {
  const u = objectOf<Partial<UsageView>>(raw);
  if (!u) return null;
  const complete = u.complete === true;
  const unknown = typeof u.unknown === "number" && Number.isFinite(u.unknown) && u.unknown > 0 ? u.unknown : 0;
  const agents = new Map<string, ModelUsageLine[]>();
  for (const row of objectsOf<Partial<UsageView["by"][number]>>(u.by)) {
    const agent = shownText(row.agent);
    const line = { model: shownText(row.model), ...usageFigures(row), submissions: count(row.submissions) };
    agents.set(agent, [...(agents.get(agent) ?? []), line]);
  }
  const rest = objectOf<Partial<NonNullable<UsageView["rest"]>>>(u.rest);
  return {
    ...usageFigures(u, complete),
    why: complete
      ? null
      : unknown > 0
        ? `${counted(unknown, "Submission", "Submissions")} not known`
        : "a Settlement is not read yet",
    agents: [...agents].map(([agent, models]) => ({ agent, models })),
    rest: rest ? { ...usageFigures(rest), submissions: count(rest.submissions) } : null,
  };
}

/** A provider's refusal as a person reads it: many answer `<status>: <JSON>`, and its `message` says
 *  why. Each other text stays as it is. */
function providerMessage(text: unknown): unknown {
  const match = typeof text === "string" ? /^(\d{3}): (\{.*\})$/s.exec(text) : null;
  if (!match) return text;
  try {
    const body = JSON.parse(match[2]!) as { message?: unknown; error?: { message?: unknown } };
    const message = body.message ?? body.error?.message;
    return typeof message === "string" ? `${match[1]}: ${message}` : text;
  } catch {
    return text;
  }
}

/** The facts of one Incident's kind, as the parts of its line. A kind that this page does not know
 *  (a newer Orchestrator's) has none. */
function incidentFacts(i: IncidentView): string[] {
  const facts: string[] = [];
  const message = (m: unknown) => (m !== undefined ? [shownText(m)] : []);
  switch (i.kind) {
    case "memory-kill": {
      if (i.peak !== undefined) {
        facts.push(`peak ${shownText(i.peak, 32)}${i.limit !== undefined ? ` of ${shownText(i.limit, 32)}` : ""}`);
      } else if (i.limit !== undefined) facts.push(`limit ${shownText(i.limit, 32)}`);
      const top = objectsOf<{ name?: unknown; bytes?: unknown }>(i.top).slice(0, 5);
      if (top.length) facts.push(`top ${top.map((p) => `${shownText(p.name, 64)} ${memorySize(p.bytes)}`).join(", ")}`);
      break;
    }
    case "kernel-kill":
      if (i.processes !== undefined) facts.push(counted(i.processes, "process", "processes"));
      if (i.cause !== undefined) facts.push(`cause ${shownText(i.cause, 32)}`);
      if (i.limit !== undefined) facts.push(`limit ${shownText(i.limit, 32)}`);
      if (i.reason !== undefined) facts.push(`reason ${shownText(i.reason)}`);
      if (i.exitCode !== undefined) facts.push(`exit ${count(i.exitCode)}`);
      break;
    case "sandbox-lost":
      facts.push(`reason ${shownText(i.reason)}`, ...message(i.message));
      break;
    case "sandbox-replaced":
      facts.push(...message(i.message));
      break;
    case "harness-restart":
      if (i.harness === "instance") facts.push("the Instance Harness");
      if (i.reason !== undefined) facts.push(`reason ${shownText(i.reason)}`);
      if (i.exitCode !== undefined) facts.push(`exit ${count(i.exitCode)}`);
      break;
    case "runaway":
      facts.push(i.reroll === true ? "the Agent may try again" : "the Agent may not try again", ...message(i.message));
      break;
    case "provider-error":
      if (i.limit === true) facts.push("provider limit");
      if (i.message !== undefined) facts.push(shownText(providerMessage(i.message)));
      break;
  }
  return facts;
}

/** Incidents that say the same: one kind, one Agent, one Workspace and the same facts. `each`: one
 *  entry for each Incident, with its time and the conversation that it happened in. */
export type IncidentGroup = {
  kind: string;
  agent: string | null;
  workspace: string | null;
  facts: string;
  each: Array<{ at: string | null; instanceId: string | null }>;
};

/** The run's Incidents, the same ones together (ADR-0087): five calls that one provider refused for
 *  one reason are one group of five. In the order that the first of each group came. */
export function incidentGroups(raw: unknown): IncidentGroup[] {
  const groups = new Map<string, IncidentGroup>();
  for (const i of objectsOf<IncidentView>(raw)) {
    const kind = shownText(i.kind, 64);
    const agent = i.agent === undefined ? null : shownText(i.agent);
    const workspace = i.workspace === undefined ? null : shownText(i.workspace);
    const facts = incidentFacts(i).join("; ");
    const key = JSON.stringify([kind, agent, workspace, facts]);
    const group = groups.get(key) ?? { kind, agent, workspace, facts, each: [] };
    group.each.push({
      at: typeof i.at === "string" ? i.at : null,
      instanceId: typeof i.instanceId === "string" ? i.instanceId : null,
    });
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** How many Incidents the run has, with the ones that the bound dropped. */
export function incidentCount(record: RunRecordView): number {
  const dropped = Object.values(objectOf<Record<string, unknown>>(record.incidentsDropped) ?? {});
  return dropped.reduce<number>(
    (n, d) => n + (typeof d === "number" && d > 0 ? d : 0),
    objectsOf(record.incidents).length,
  );
}

/** Each kind of Incident, in the order that `jr2 status` names them — mirrors `INCIDENT_KINDS` in
 *  incidents.ts. */
const INCIDENT_KINDS = [
  "memory-kill",
  "kernel-kill",
  "sandbox-lost",
  "sandbox-replaced",
  "harness-restart",
  "runaway",
  "provider-error",
  "orchestrator-restart",
];

/** How many Incidents of each kind the bound dropped (ADR-0087), in the order of the kinds, as one
 *  line. Null when it dropped none. */
export function droppedLine(raw: unknown): string | null {
  const dropped = objectOf<Record<string, unknown>>(raw);
  if (!dropped) return null;
  const rank = (k: string) => (INCIDENT_KINDS.includes(k) ? INCIDENT_KINDS.indexOf(k) : INCIDENT_KINDS.length);
  const parts = Object.entries(dropped)
    .filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]) && e[1] > 0)
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([kind, n]) => `${count(n)} ${shownText(kind, 64)}`);
  return parts.length ? `incidents dropped: ${parts.join(", ")}; the run keeps the newest 50` : null;
}

/** Each Workspace's figures (ADR-0087): the peak of the Sandbox container against its limit, and the
 *  refusals of its `proxy`. `final`: the read before the Sandbox's delete came. */
export function workspaceFigures(
  raw: unknown,
): Array<{ workspace: string; memory: string; refusals: string; final: boolean }> {
  return objectsOf<WorkspaceFiguresView>(raw).map((w) => {
    const limit = w.containerLimitBytes !== undefined ? ` of ${memorySize(w.containerLimitBytes)}` : "";
    const memory = w.peakBytes !== undefined ? `${memorySize(w.peakBytes)}${limit}` : "not reported";
    const refused = [
      [w.egressRefusals, "the Egress list"],
      [w.dnsRefusals, "DNS"],
      [w.dialGuardRefusals, "the dial guard"],
    ] as const;
    const by = refused.flatMap(([n, who]) => (n ? [`${count(n)} by ${who}`] : []));
    const refusals = refused.every(([n]) => n === undefined) ? "not reported" : by.join(", ") || "0";
    return { workspace: shownText(w.workspace), memory, refusals, final: w.final === true };
  });
}

/** The part of a `GET /runs/:id` answer that the run page shows of the run's record (ADR-0087), or
 *  null when the answer has none of it. Each field is kept only when it has its kind of value. */
export function recordOf(body: unknown): RunRecordView | null {
  const b = objectOf<Record<string, unknown>>(body);
  if (!b) return null;
  const record: RunRecordView = {};
  if (typeof b.title === "string") record.title = b.title;
  if (b.titleGenerated === true) record.titleGenerated = true;
  if (typeof b.startedAt === "string") record.startedAt = b.startedAt;
  if (typeof b.endedAt === "string") record.endedAt = b.endedAt;
  if (Array.isArray(b.functions) && b.functions.length) record.functions = b.functions as FunctionView[];
  if (typeof b.functionsDropped === "number") record.functionsDropped = b.functionsDropped;
  if (Array.isArray(b.effects) && b.effects.length) record.effects = b.effects as EffectView[];
  if (typeof b.effectsDropped === "number") record.effectsDropped = b.effectsDropped;
  const usage = objectOf<UsageView>(b.usage);
  if (usage) record.usage = usage;
  if (Array.isArray(b.incidents) && b.incidents.length) record.incidents = b.incidents as IncidentView[];
  const dropped = objectOf<Record<string, number>>(b.incidentsDropped);
  if (dropped) record.incidentsDropped = dropped;
  if (Array.isArray(b.workspaces) && b.workspaces.length) record.workspaces = b.workspaces as WorkspaceFiguresView[];
  return Object.keys(record).length ? record : null;
}

/** The most times that the page reads an ended run again for the facts that come after its end
 *  (ADR-0087). At one read for each snapshot of the fleet (10 s), that is two minutes: more than the
 *  bound of a read of a swept Submission's Settlement (25 s) and of the read before a Sandbox's
 *  delete. */
export const REREAD_LIMIT = 12;

/** Whether the page reads the SELECTED run again at a snapshot of the fleet, after `reads` such
 *  reads of it: only while the run is not live (a live run is read again at each of its frames),
 *  its Usage is not complete or a Workspace's figures are not final, and `reads` is below
 *  {@link REREAD_LIMIT}. A Submission whose Usage is not known stays so, and a lost Sandbox gets
 *  no final read: the limit is what stops the reads of such a run. */
export function rereadSelected(store: Store, reads: number): boolean {
  const id = store.selectedRunId;
  if (id === null || store.runs.has(id) || reads >= REREAD_LIMIT) return false;
  const record = store.records.get(id);
  if (!record) return false;
  const usage = objectOf<Partial<UsageView>>(record.usage);
  return (
    (usage !== undefined && usage.complete !== true) ||
    objectsOf<WorkspaceFiguresView>(record.workspaces).some((w) => w.final !== true)
  );
}

// ---- The steps of a run, in time order ----------------------------------------------------------

/** One step of the Activity tab. `conversation`: the Instance ID that the step opens. */
export type Step = {
  at: string | null;
  kind: "run" | "effect" | "agent" | "incident";
  text: string;
  /** The child Machine of an Effect, by its actor path. */
  where?: string;
  /** Why an Effect did not do its work. */
  why?: string;
  /** An Agent's step: its name; the text is then the conversation's title. */
  agent?: string;
  conversation?: string;
  end: string;
  tone: Tone;
  /** A Script's step: its command lines, and how many older ones the record does not have. */
  commands?: CommandLine[];
  older?: number;
};

type Tone = "live" | "ok" | "bad" | "dim";

/** One command line of a Script, and how it ended when that says something: not for a code 0. */
export type CommandLine = { line: string; end: string; tone: Tone };

/** The most characters of a command line: the record has no longer one. */
const SHOWN_LINE = 1001;

function commandLine(p: ProgramView, running: boolean): CommandLine {
  const line = shownText(p.line ?? p.program, SHOWN_LINE);
  if (p.outcome === undefined)
    return running ? { line, end: "running", tone: "live" } : { line, end: "ended with the Script", tone: "dim" };
  if (p.outcome === "exited") {
    if (p.code === 0) return { line, end: "", tone: "dim" };
    return { line, end: `exit ${typeof p.code === "number" ? p.code : "?"}`, tone: "bad" };
  }
  const by = p.outcome === "killed" && p.signal !== undefined ? ` by ${shownText(p.signal, 32)}` : "";
  return { line, end: `${shownText(p.outcome, 32)}${by}`, tone: "bad" };
}

const FUNCTION_TONE: Record<string, Tone> = { running: "live", returned: "dim", aborted: "dim" };

/** How an Effect ended, by the fact of its kind: the status of an answer or of a run that it waited for, an exit code, a
 *  signal, or its outcome, such as `pushed`. */
function effectEnd(e: EffectView): string {
  const outcome = shownText(e.outcome, 32);
  if (e.outcome === "response" || e.outcome === "settled") return shownText(String(e.status ?? outcome), 32);
  if (e.outcome === "exited") return `exit ${typeof e.code === "number" ? e.code : "?"}`;
  if (e.outcome === "killed" && e.signal !== undefined) return `killed by ${shownText(e.signal, 32)}`;
  // An answer of an MCP server that says that it is an error.
  if (e.outcome === "returned" && e.passed === false) return "error";
  return outcome;
}

/** The steps of a run, in time order (ADR-0032): its start, each Script, Query and other Effect, each Agent's
 *  conversation, each Incident that no conversation shows, and its end. An Effect's time is its end,
 *  as the run's record has it. */
export function runSteps(
  record: RunRecordView | undefined,
  rows: readonly ConversationRow[],
  status: string | null,
): Step[] {
  const steps: Step[] = [];
  for (const f of objectsOf<FunctionView>(record?.functions)) {
    steps.push({
      at: typeof f.at === "string" ? f.at : null,
      kind: "effect",
      text: shownText(f.slot),
      ...(f.child ? { where: shownText(f.child) } : {}),
      end: shownText(f.outcome, 32),
      tone: FUNCTION_TONE[f.outcome] ?? "bad",
      ...(f.kind === "script"
        ? { commands: objectsOf<ProgramView>(f.programs).map((p) => commandLine(p, f.outcome === "running")) }
        : {}),
      ...(typeof f.programsDropped === "number" ? { older: f.programsDropped } : {}),
    });
  }
  for (const e of objectsOf<EffectView>(record?.effects)) {
    steps.push({
      at: typeof e.at === "string" ? e.at : null,
      kind: "effect",
      text: shownText(e.slot),
      ...(e.child ? { where: shownText(e.child) } : {}),
      ...(e.passed === false && e.reason ? { why: shownText(e.reason) } : {}),
      end: effectEnd(e),
      tone: e.outcome === "running" ? "live" : e.passed === false ? "bad" : "dim",
    });
  }
  for (const row of rows) {
    const end = turnEnd(row);
    steps.push({
      at: row.startedAt ?? null,
      kind: "agent",
      agent: shownText(row.agent),
      text: row.title === undefined ? "" : shownText(row.title),
      conversation: row.instanceId,
      end: end?.text ?? "",
      tone: end?.tone ?? "dim",
    });
  }
  const shown = new Set(rows.map((r) => r.instanceId));
  for (const i of objectsOf<IncidentView>(record?.incidents)) {
    if (i.instanceId !== undefined && shown.has(i.instanceId)) continue;
    steps.push({
      at: typeof i.at === "string" ? i.at : null,
      kind: "incident",
      text: incidentFacts(i).join("; "),
      end: shownText(i.kind, 64),
      tone: "bad",
    });
  }
  steps.sort((a, b) => (Date.parse(a.at ?? "") || 0) - (Date.parse(b.at ?? "") || 0));
  if (record?.startedAt)
    steps.unshift({ at: record.startedAt, kind: "run", text: "run started", end: "", tone: "dim" });
  if (record?.endedAt) {
    const tone = status === "done" ? "ok" : status === "error" || status === "failed" ? "bad" : "dim";
    steps.push({ at: record.endedAt, kind: "run", text: "run ended", end: status ?? "", tone });
  }
  return steps;
}

// ---- Times --------------------------------------------------------------------------------------

const two = (n: number): string => String(n).padStart(2, "0");

/** The time of day, in the reader's zone: `17:34:16`. */
export function clock(iso: string | null | undefined): string {
  const d = new Date(iso ?? "");
  return Number.isNaN(d.getTime()) ? "" : `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** A time as a list names it, in the reader's zone: `today 17:33`, `yesterday 09:10`, `Dec 12 17:33`,
 *  with the year when it is not this one. */
export function dayTime(iso: string | null | undefined, now: number): string {
  const d = new Date(iso ?? "");
  if (Number.isNaN(d.getTime())) return "";
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const today = new Date(now);
  const before = new Date(now);
  before.setDate(before.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return `today ${time}`;
  if (d.toDateString() === before.toDateString()) return `yesterday ${time}`;
  const month = d.toLocaleString("en-US", { month: "short" });
  const year = d.getFullYear() === today.getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${month} ${d.getDate()}${year} ${time}`;
}

/** How long ago a time is, in its largest unit: `3 min ago`, `5 h ago`, `12 d ago`. */
export function ago(iso: string | null | undefined, now: number): string {
  const m = Math.floor((now - Date.parse(iso ?? "")) / 60_000);
  if (!Number.isFinite(m)) return "";
  if (m < 1) return "now";
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`;
}

/** The day of a time as a list's heading names it: `today`, `yesterday`, `Mon, Dec 28`, with the year
 *  when it is not this one. */
export function dayOf(iso: string | null | undefined, now: number): string {
  const d = new Date(iso ?? "");
  if (Number.isNaN(d.getTime())) return "no time";
  const today = new Date(now);
  const before = new Date(now);
  before.setDate(before.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "today";
  if (d.toDateString() === before.toDateString()) return "yesterday";
  const year = d.getFullYear() === today.getFullYear() ? {} : { year: "numeric" as const };
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...year });
}

/** A duration in its two largest units: `45 s`, `1 m 18 s`, `2 h 5 m`, `3 d 4 h`. Null when it is not
 *  known. */
export function duration(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m ${s % 60} s`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m`;
  return `${Math.floor(s / 86_400)} d ${Math.floor((s % 86_400) / 3600)} h`;
}
