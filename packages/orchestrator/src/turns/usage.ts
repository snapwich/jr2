// The Usage of a run (ADR-0087): plain data that the run's record keeps and saves in its blob as
// JSON, and the pure logic over it.
//
// The Usage of each Submission of the run comes off the Harness wire on its Settlement
// (`SubmissionUsage`). `checkUsage` checks it as it comes off the wire. `countUsage` adds one
// Submission to the record: by Agent and model (`UsageRow`), with a bound on the rows. A Submission
// whose Usage is not known adds 1 to `unknown`. A read of a Settlement that goes on after its Agent
// actor stopped is on the `open` list until it counts, so a restore that cuts it counts it as not
// known (`restoreOpen`). `usageView` gives what `RunStatus` shows, and `usageCost` what `RunSummary`
// shows.
//
// Each function takes the saved value as it is, or `undefined` for a run (or an older blob) that
// has none, and gives a new value. No function changes its input, and no function throws on data:
// a saved value out of its shape is read as far as it is in its shape (`readUsage`).
//
// The costs are floats, and a sum of floats depends on the order of the sum: a reader compares a
// cost with a tolerance, never for equality.

import type { ModelUsage, SubmissionUsage } from "@jr2/agent-protocol/wire";

export type { ModelUsage } from "@jr2/agent-protocol/wire";

/** The Usage of one Agent on one model in a run. `agent`: the Agent's slot name (the name in its
 * Machine), which two Agents with one name in two Machines of the run share. `model`: the model
 * specifier (`<provider>/<model id>`), or `other` for the models that the key rule put together
 * (`usageKey`). `submissions`: the count of Submissions that added to this row; a Submission on two
 * models adds 1 to each of two rows. Both names are data: a reader escapes them where it shows
 * them. */
export type UsageRow = { agent: string; model: string } & ModelUsage & { submissions: number };

/** The Usage that the bound of `MAX_USAGE_ROWS` kept out of the rows: the sum, and the count of the
 * Submissions that added to it. */
export type UsageRest = ModelUsage & { submissions: number };

/** A read of a Settlement that goes on after its Agent actor stopped: the key of the admission
 * ledger's entry, and the Submission. */
export type OpenRead = { key: string; submissionId: string };

/** The Usage of a run, as its blob saves it. `rows`: by Agent and model, in the order that they
 * were first counted, at most `MAX_USAGE_ROWS`. `rest`: the Usage of each row past the bound;
 * absent when there is none. `unknown`: the count of Submissions whose Usage is not known. `open`:
 * the reads that were open at the last save, at most `MAX_OPEN_READS`; absent when there is none. */
export type UsageRecord = { rows: UsageRow[]; rest?: UsageRest; unknown: number; open?: OpenRead[] };

/** The Usage of a run, as `RunStatus` shows it: the sum over all its counted Submissions (the
 * fields of `ModelUsage`), and its parts. `complete`: false while a read of a Settlement is open or a
 * Submission's Usage is not known; the sum is then a lower bound. `unknown`: the count of
 * Submissions whose Usage is not known; absent when 0. `by`: the Usage by Agent and model, in the
 * order that each was first counted. `rest`: the Usage of the Agents and models past the bound of
 * the rows; absent when there is none. `cost` is a sum of floats: compare it with a tolerance. */
export type RunUsage = ModelUsage & { complete: boolean; unknown?: number; by: UsageRow[]; rest?: UsageRest };

/** The most rows (Agent and model) that the record of one run keeps. Past it, the Usage of a new
 * row goes to `rest`. */
export const MAX_USAGE_ROWS = 64;
/** The most open reads that the record of one run keeps. Past it, a read counts as not known at
 * once. */
export const MAX_OPEN_READS = 64;
/** The most keys of a Settlement's `byModel`. */
export const MAX_BY_MODEL_KEYS = 8;
/** The most bytes of a key of `byModel`, of a model on a row, and of an Agent's name on a row. */
export const MAX_USAGE_NAME_BYTES = 200;
/** The model of a row for each model that is not one of the Turn's models. */
export const OTHER_MODEL = "other";

const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost"] as const;

const ZERO: ModelUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

/** The result of `checkUsage`. `ok` with `usage`: a known Usage. `ok` with no `usage`: the
 * Settlement has none, so its Usage is not known. Not `ok`: the `usage` is out of its shape and is
 * refused as a whole, so its Usage is not known; `reason` names the field for the `bad-settlement`
 * line (`usage`, `usage.<field>` or `usage.byModel`). */
export type UsageCheck = { ok: true; usage?: SubmissionUsage } | { ok: false; reason: string };

/** Checks the `usage` of a Settlement as it came off the wire. Each number is finite and 0 or more.
 * `byModel`, when present, is an object of at most `MAX_BY_MODEL_KEYS` keys, each not empty and of
 * at most `MAX_USAGE_NAME_BYTES` bytes, and each entry is a `ModelUsage`. A field that is not of
 * `SubmissionUsage` is left out. An empty `byModel` is left out, so the fields count. */
export function checkUsage(raw: unknown): UsageCheck {
  if (raw === undefined) return { ok: true };
  const top = modelUsageOf(raw);
  if (typeof top === "string") return { ok: false, reason: top === "" ? "usage" : `usage.${top}` };
  const byModel = (raw as { byModel?: unknown }).byModel;
  if (byModel === undefined) return { ok: true, usage: top };
  if (!isRecord(byModel)) return { ok: false, reason: "usage.byModel" };
  const entries = Object.entries(byModel);
  if (entries.length > MAX_BY_MODEL_KEYS) return { ok: false, reason: "usage.byModel" };
  const kept: [string, ModelUsage][] = [];
  for (const [key, entry] of entries) {
    if (key.length === 0 || bytes(key) > MAX_USAGE_NAME_BYTES) return { ok: false, reason: "usage.byModel" };
    const usage = modelUsageOf(entry);
    if (typeof usage === "string") return { ok: false, reason: "usage.byModel" };
    kept.push([key, usage]);
  }
  if (kept.length === 0) return { ok: true, usage: top };
  return { ok: true, usage: { ...top, byModel: Object.fromEntries(kept) } };
}

/** The model of a row for the key `key` of a Settlement's `byModel` (ADR-0087): `key` when it is a model
 * specifier whose provider (the part before the first `/`) is the provider of `admitted`, the model
 * of the Turn's admission; else `OTHER_MODEL`. With no `admitted`, or one that is not a specifier,
 * each key is `OTHER_MODEL`. */
export function usageKey(key: string, admitted: string | undefined): string {
  const provider = providerOf(admitted);
  if (provider === undefined) return OTHER_MODEL;
  return providerOf(key) === provider ? key : OTHER_MODEL;
}

/** The provider of a model specifier of at most `MAX_USAGE_NAME_BYTES` bytes, or undefined when
 * `model` is not one. */
function providerOf(model: string | undefined): string | undefined {
  if (typeof model !== "string" || bytes(model) > MAX_USAGE_NAME_BYTES) return undefined;
  const slash = model.indexOf("/");
  return slash > 0 && slash < model.length - 1 ? model.slice(0, slash) : undefined;
}

/** Adds the Usage of one Submission of the Agent `where.agent`, admitted with the model
 * `where.model`, to the record. `usage` is checked again (`checkUsage`). When it has `byModel`, each
 * key becomes a row's model by `usageKey`, the keys that become `OTHER_MODEL` are added together,
 * and the fields beside `byModel` are not read. With no `byModel`, the fields count under
 * `where.model`, or under `OTHER_MODEL` when that is not a specifier. An Agent's name is cut to
 * `MAX_USAGE_NAME_BYTES` bytes. Each row adds 1 to its `submissions`; a new row past
 * `MAX_USAGE_ROWS` goes to `rest`, which adds 1 for the Submission. A `usage` that is absent or out
 * of its shape, or one that would make a row, `rest` or the sum of all of them a number that is not
 * finite, counts the Submission as not known
 * (`countUnknown`). The caller counts each Submission once. */
export function countUsage(
  record: UsageRecord | undefined,
  where: { agent: string; model?: string },
  usage: SubmissionUsage | undefined,
): UsageRecord {
  return countSubmission(record, where, usage).record;
}

/** One part of a Submission that the record counted: the model of its row (a model specifier, or
 * `OTHER_MODEL`) and its Usage. A part that went to `rest` keeps its model here. */
export type CountedPart = { model: string } & ModelUsage;

/** {@link countUsage}, and the parts that it counted: one for each model of the Submission. No part
 * when the Submission counted as not known. */
export function countSubmission(
  record: UsageRecord | undefined,
  where: { agent: string; model?: string },
  usage: SubmissionUsage | undefined,
): { record: UsageRecord; counted: CountedPart[] } {
  const unknown = () => ({ record: countUnknown(record), counted: [] });
  const check = checkUsage(usage);
  if (!check.ok || check.usage === undefined) return unknown();
  const known = check.usage;
  const agent = cutText(typeof where.agent === "string" ? where.agent : "", MAX_USAGE_NAME_BYTES);
  const parts = new Map<string, ModelUsage>();
  if (known.byModel) {
    for (const [key, entry] of Object.entries(known.byModel)) {
      const model = usageKey(key, where.model);
      parts.set(model, plus(parts.get(model) ?? ZERO, entry));
    }
  } else {
    parts.set(providerOf(where.model) !== undefined ? where.model! : OTHER_MODEL, pick(known));
  }
  const now = readUsage(record) ?? empty();
  const rows = [...now.rows];
  let rest = now.rest;
  let toRest = false;
  for (const [model, part] of parts) {
    const at = rows.findIndex((r) => r.agent === agent && r.model === model);
    if (at >= 0) {
      const was = rows[at]!;
      rows[at] = { agent, model, ...plus(was, part), submissions: was.submissions + 1 };
    } else if (rows.length < MAX_USAGE_ROWS) {
      rows.push({ agent, model, ...part, submissions: 1 });
    } else {
      rest = { ...plus(rest ?? ZERO, part), submissions: rest?.submissions ?? 0 };
      toRest = true;
    }
  }
  if (toRest && rest) rest = { ...rest, submissions: rest.submissions + 1 };
  if (!rows.every(finite) || (rest && !finite(rest)) || !finite(total(rows, rest))) return unknown();
  return {
    record: { ...now, rows, ...(rest ? { rest } : {}) },
    counted: [...parts].map(([model, part]) => ({ model, ...part })),
  };
}

/** How many more Submissions `after` counts as not known than `before`: 0 or more. Each value is
 * read as `readUsage` reads it, so a value out of its shape counts 0. */
export function unknownAdded(before: unknown, after: unknown): number {
  return Math.max(0, (readUsage(after)?.unknown ?? 0) - (readUsage(before)?.unknown ?? 0));
}

/** Counts one Submission whose Usage is not known: 1 more in `unknown`. */
export function countUnknown(record: UsageRecord | undefined): UsageRecord {
  const now = readUsage(record) ?? empty();
  return { ...now, unknown: now.unknown + 1 };
}

/** Adds a read that goes on after its Agent actor stopped to `open`. `opened` is false when the
 * list is at `MAX_OPEN_READS`: then the Submission counts as not known at once, and its read must
 * not count it again. A read that is on the list already changes nothing and is `opened`. */
export function openRead(record: UsageRecord | undefined, read: OpenRead): { record: UsageRecord; opened: boolean } {
  const now = readUsage(record) ?? empty();
  const open = now.open ?? [];
  if (open.some((o) => same(o, read))) return { record: now, opened: true };
  if (open.length >= MAX_OPEN_READS) return { record: countUnknown(now), opened: false };
  return { record: { ...now, open: [...open, { key: read.key, submissionId: read.submissionId }] }, opened: true };
}

/** Removes a read from `open`, in the same save that counts its Submission (`countUsage` or
 * `countUnknown`). A read that is not on the list changes nothing. */
export function closeRead(record: UsageRecord | undefined, read: OpenRead): UsageRecord | undefined {
  const now = readUsage(record);
  if (!now?.open?.some((o) => same(o, read))) return now;
  const open = now.open.filter((o) => !same(o, read));
  const { open: _was, ...rest } = now;
  return { ...rest, ...(open.length > 0 ? { open } : {}) };
}

/** The record of a restored run: each read still on `open` counts as not known, because no reader
 * holds it after a restart, and `open` is emptied. */
export function restoreOpen(record: UsageRecord | undefined): UsageRecord | undefined {
  const now = readUsage(record);
  if (!now?.open?.length) return now;
  const { open, ...rest } = now;
  return { ...rest, unknown: now.unknown + open.length };
}

/** True when the record has a counted Submission: a row, or `rest`. A Submission of cost 0 counts. */
export function hasCounted(record: UsageRecord | undefined): boolean {
  const now = readUsage(record);
  return now !== undefined && (now.rows.length > 0 || now.rest !== undefined);
}

/** True when the Usage is complete: no read is open and no Submission's Usage is not known. */
export function usageComplete(record: UsageRecord | undefined): boolean {
  const now = readUsage(record);
  return now === undefined || (now.unknown === 0 && !now.open?.length);
}

/** What `RunStatus` shows of the record, or undefined when the run has no counted Submission, no
 * Submission whose Usage is not known and no open read. The sum is the sum of the rows and `rest`. */
export function usageView(record: UsageRecord | undefined): RunUsage | undefined {
  const now = readUsage(record);
  if (now === undefined) return undefined;
  if (!hasCounted(now) && now.unknown === 0 && !now.open?.length) return undefined;
  return {
    ...total(now.rows, now.rest),
    complete: usageComplete(now),
    ...(now.unknown > 0 ? { unknown: now.unknown } : {}),
    by: now.rows.map((r) => ({ ...r })),
    ...(now.rest ? { rest: { ...now.rest } } : {}),
  };
}

/** What `RunSummary` shows of the record: `cost`, the sum of the costs, when the run has a counted
 * Submission (also when the sum is 0); `costComplete: false` when the Usage is not complete (also
 * when the run has no counted Submission). Each is absent otherwise. */
export function usageCost(record: UsageRecord | undefined): { cost?: number; costComplete?: false } {
  const view = usageView(record);
  if (view === undefined) return {};
  return {
    ...(hasCounted(record) ? { cost: view.cost } : {}),
    ...(view.complete ? {} : { costComplete: false as const }),
  };
}

/** The record as far as it is in its shape, or undefined when it is not a record at all. A row, a
 * `rest` or an open read out of its shape is left out; an `unknown` that is not a count is 0. */
export function readUsage(record: unknown): UsageRecord | undefined {
  if (!isRecord(record)) return undefined;
  const rows = Array.isArray(record.rows) ? record.rows.filter(isRow).slice(0, MAX_USAGE_ROWS) : [];
  const restUsage = modelUsageOf(record.rest);
  const restCount = isRecord(record.rest) ? record.rest.submissions : undefined;
  const rest =
    typeof restUsage !== "string" && isCount(restCount) ? { ...restUsage, submissions: restCount } : undefined;
  const unknown = isCount(record.unknown) ? record.unknown : 0;
  const open = Array.isArray(record.open) ? record.open.filter(isOpenRead).slice(0, MAX_OPEN_READS) : [];
  return {
    rows: rows.map((r) => ({ agent: r.agent, model: r.model, ...pick(r), submissions: r.submissions })),
    ...(rest ? { rest } : {}),
    unknown,
    ...(open.length > 0 ? { open: open.map((o) => ({ key: o.key, submissionId: o.submissionId })) } : {}),
  };
}

const empty = (): UsageRecord => ({ rows: [], unknown: 0 });

const same = (a: OpenRead, b: OpenRead) => a.key === b.key && a.submissionId === b.submissionId;

function plus(a: ModelUsage, b: ModelUsage): ModelUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
  };
}

const pick = (u: ModelUsage): ModelUsage => plus(ZERO, u);

/** The sum of the rows and `rest`: the run's Usage. */
function total(rows: readonly ModelUsage[], rest: ModelUsage | undefined): ModelUsage {
  let sum = ZERO;
  for (const row of rows) sum = plus(sum, row);
  return rest ? plus(sum, rest) : sum;
}

const finite = (u: ModelUsage) => FIELDS.every((f) => Number.isFinite(u[f]));

/** A `ModelUsage` of the five fields of `raw` alone, or the name of the first field that is not a
 * finite number of 0 or more (`""` when `raw` is not an object). */
function modelUsageOf(raw: unknown): ModelUsage | string {
  if (!isRecord(raw)) return "";
  const out = { ...ZERO };
  for (const field of FIELDS) {
    const n = raw[field];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return field;
    out[field] = n;
  }
  return out;
}

function isRow(raw: unknown): raw is UsageRow {
  return (
    isRecord(raw) &&
    typeof raw.agent === "string" &&
    typeof raw.model === "string" &&
    typeof modelUsageOf(raw) !== "string" &&
    isCount(raw.submissions)
  );
}

function isOpenRead(raw: unknown): raw is OpenRead {
  return isRecord(raw) && typeof raw.key === "string" && typeof raw.submissionId === "string";
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const bytes = (text: string) => encoder.encode(text).length;

/** `text` cut to at most `max` bytes of UTF-8, at a code point. */
function cutText(text: string, max: number): string {
  const encoded = encoder.encode(text);
  if (encoded.length <= max) return text;
  let end = max;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(encoded.subarray(0, end));
}
