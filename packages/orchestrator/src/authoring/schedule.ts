// `schedule(spec)` (ADR-0017): the Schedule, the Source adapter for time. It is a pull Source and
// nothing more: `next` reads the clock and gives the latest due time of a cron expression as one
// item, a tick. A standing Pool of runs does the rest. The key of a tick's run is the record that
// the tick ran, for `runs.retain`, and `maxLate` drops a tick before that record is swept, so the
// Schedule keeps no state of its own.
//
// THE READ IS THE TRUTH. "The latest due time" is a level that `next` can read again, as a read
// Source reads its set. So a restart, a hand-over and a resume each ask again and lose nothing, and
// a Pool that was down for ten ticks gets one item, not ten.
//
// WHAT IT DOES NOT KNOW. It cannot tell a tick that the Orchestrator missed from a tick that came
// before the Workflow was published: `maxLate` is the one answer to both.

import { fromPromise } from "xstate";
import { Cron } from "croner";
import { periodMs } from "../lib/duration.ts";
import type { PoolNextInput, SourceSpec } from "./pool.ts";

/** One due time of a Schedule: the item that its Pool gets. */
export type Tick = {
  /** The key of this tick's run: the Schedule's `id`, `@`, and `at`. Give it to the Pool:
   * `itemId: (tick) => tick.id`. */
  id: string;
  /** The due time, as a UTC ISO string such as `"2026-12-28T10:00:00Z"`. It is the time that the
   * cron expression names, not the time that the run started. */
  at: string;
};

/** What you pass to `schedule()`. Each field is required. */
export type ScheduleSpec = {
  /** The name of this Schedule. It starts the key of each tick's run, so two Schedules that
   * dispatch to one Workflow must have different ids. */
  id: string;
  /** When a tick is due: a cron expression of 5 fields (minute, hour, day of month, month, day of
   * week), such as `"0 3 * * 1"` for 03:00 each Monday. */
  cron: string;
  /** The IANA time zone in which the expression is read, such as `"America/Denver"` or `"UTC"`.
   * At a change to daylight saving time, a local time that does not exist is due one time, at the
   * first time after it that exists. A local time that occurs two times is due one time, at the
   * first. */
  timeZone: string;
  /** How late a tick can start: a number and `m`, `h`, `d` or `w`, such as `"1h"` or `"6d"`. At
   * least `"2m"`, and shorter than `runs.retain`. The Pool gives only the latest due tick, and only
   * while that tick is not older than this. A short value skips a tick that the Orchestrator
   * missed. A long value starts that tick when the Orchestrator is back, and it also starts the
   * latest tick at once when the Workflow is first published. */
  maxLate: `${number}${"m" | "h" | "d" | "w"}`;
};

/** How often a parked Pool asks its Schedule again, in milliseconds. A tick starts at most this
 * long after it is due. */
export const SCHEDULE_POLL_MS = 60_000;

/** The shortest `maxLate`: two polls, so a tick is never too late before the Pool has asked. */
const MAX_LATE_MIN = "2m";

/** What jr2 reads of a Schedule: its spec, and `maxLate` in milliseconds. */
export type ScheduleInfo = ScheduleSpec & { maxLateMs: number };

const SCHEDULE = Symbol.for("jr2.source.schedule");

/** What a Schedule says of itself, or undefined for any other Source. */
export function scheduleOf(source: unknown): ScheduleInfo | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const info = (source as Record<symbol, unknown>)[SCHEDULE];
  return typeof info === "object" && info !== null ? (info as ScheduleInfo) : undefined;
}

/** The clock of a Schedule: the time now, and how often a parked Pool asks again. A test replaces
 * it. */
export type ScheduleClock = { now: () => number; pollEvery: number };

/** Why a spec is not a Schedule, with the fix, or the cron that reads it. */
function read(spec: ScheduleSpec): { fault: string } | { cron: Cron; maxLateMs: number } {
  if (typeof spec.cron !== "string" || spec.cron.trim().split(/\s+/).length !== 5) {
    return {
      fault:
        `its cron ${JSON.stringify(spec.cron)} is not an expression of 5 fields (minute, hour, day of month, ` +
        'month, day of week), such as "0 3 * * 1": a Schedule has a resolution of one minute, so it takes no ' +
        "field for seconds and no name such as @weekly",
    };
  }
  if (typeof spec.timeZone !== "string" || spec.timeZone === "") {
    return {
      fault: 'it has no timeZone: give the IANA time zone of the expression, such as "America/Denver" or "UTC"',
    };
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: spec.timeZone });
  } catch {
    return {
      fault: `its timeZone ${JSON.stringify(spec.timeZone)} is not an IANA time zone, such as "America/Denver" or "UTC"`,
    };
  }
  const maxLateMs = typeof spec.maxLate === "string" ? periodMs(spec.maxLate) : undefined;
  if (maxLateMs === undefined || /s$/.test(spec.maxLate)) {
    return {
      fault:
        `its maxLate ${JSON.stringify(spec.maxLate)} is not a duration — a number and m, h, d or w, such as "1h": ` +
        "how late a tick can start before the Pool drops it",
    };
  }
  if (maxLateMs < periodMs(MAX_LATE_MIN)!) {
    return {
      fault:
        `its maxLate ${JSON.stringify(spec.maxLate)} is shorter than ${JSON.stringify(MAX_LATE_MIN)}: a parked Pool ` +
        "asks its Schedule each minute, so a shorter one can drop a tick before the Pool asks",
    };
  }
  try {
    return { cron: new Cron(spec.cron.trim(), { timezone: spec.timeZone, mode: "5-part", paused: true }), maxLateMs };
  } catch (err) {
    return {
      fault: `its cron ${JSON.stringify(spec.cron)} does not parse: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * `schedule()` with the clock as a parameter, for a test. A Workflow uses {@link schedule}.
 *
 * @internal
 */
export function scheduleSource(
  spec: ScheduleSpec,
  clock: ScheduleClock = { now: Date.now, pollEvery: SCHEDULE_POLL_MS },
): SourceSpec<Tick> {
  const name = JSON.stringify(spec?.id ?? "");
  if (typeof spec?.id !== "string" || spec.id === "") {
    throw new Error(
      'schedule(): it has no id — give the Schedule a name, such as "deps-weekly": it starts the key of each ' +
        "tick's run (ADR-0017)",
    );
  }
  const parsed = read(spec);
  if ("fault" in parsed) throw new Error(`schedule(${name}): ${parsed.fault} (ADR-0017)`);
  const { cron, maxLateMs } = parsed;

  // croner's `previousRuns` gives the times before its reference, and its reference has no
  // milliseconds. So ask from one second later, and drop a time that is still to come.
  const latestDue = (now: number): Date | undefined =>
    cron.previousRuns(2, new Date(now + 1000)).find((due) => due.getTime() <= now);

  const source: SourceSpec<Tick> = {
    next: fromPromise(async ({ input }: { input: PoolNextInput }): Promise<Tick | null> => {
      const now = clock.now();
      const due = latestDue(now);
      if (due === undefined || now - due.getTime() > maxLateMs) return null;
      const at = due.toISOString().replace(/\.\d{3}Z$/, "Z");
      const tick: Tick = { id: `${spec.id}@${at}`, at };
      return input.active.includes(tick.id) || input.settled.includes(tick.id) ? null : tick;
    }),
    pollEvery: clock.pollEvery,
  };
  // Enumerable, so a spread of the Source keeps the mark.
  Object.defineProperty(source, SCHEDULE, { value: { ...spec, maxLateMs } satisfies ScheduleInfo, enumerable: true });
  return source;
}

/**
 * Declare a Schedule: a Source that gives one item, a tick, for each due time of a cron
 * expression. Give it to a standing Pool of runs, and each tick starts one run of the Pool's
 * Workflow.
 *
 * The Pool gets only the latest due tick, and only while that tick is not older than `maxLate`. So
 * a Pool that was down for many ticks starts one run at the most. With `cap: 1`, a tick that comes
 * while the last run is live waits for that run to end, and starts if it is not too late then.
 *
 * A tick has one run. A run that fails is not started again: start it yourself with
 * `jr2 run <workflow>`, which is also how you start a run before its time. A parked Pool asks its
 * Schedule each minute, so a run starts at most one minute after its tick.
 *
 * `pool()` refuses a Schedule on a Pool that does not stand, and an `itemId` that does not give
 * the tick's `id`. `jr2 up` refuses a `maxLate` that is not shorter than `runs.retain`: jr2 knows
 * that a tick ran by the row of its run, which it keeps for that long.
 *
 * @param spec - `id`, `cron`, `timeZone` and `maxLate`. See {@link ScheduleSpec}.
 * @returns A pull Source whose items are {@link Tick}s.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import { dispatch, pool, schedule } from "@jr2/orchestrator";
 *
 * const depsDoor = z.object({ dueAt: z.string() });
 *
 * export const machine = pool(dispatch("deps", { input: depsDoor, wait: true }), {
 *   id: "deps-weekly",
 *   standing: true,
 *   cap: 1,
 *   source: schedule({ id: "deps-weekly", cron: "0 3 * * 1", timeZone: "America/Denver", maxLate: "6d" }),
 *   itemId: (tick) => tick.id,
 *   itemInput: (tick) => ({ dueAt: tick.at }),
 * });
 * ```
 *
 * @see docs/guides/run-a-workflow-on-a-schedule.md
 * @see docs/concepts/pools-and-sources.md
 * @see docs/reference/decisions/0017-pool-over-a-source-port.md
 */
export function schedule(spec: ScheduleSpec): SourceSpec<Tick> {
  return scheduleSource(spec);
}
