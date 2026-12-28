import { z } from "zod";
import { dispatch, pool, schedule } from "@jr2/orchestrator";

// The door of the deps Workflow: each tick is one run of it.
const depsDoor = z.object({ dueAt: z.string() });

// A Schedule: one tick at 03:00 each Monday, in the time zone of Denver. A tick can start up to
// 6 days late.
const mondays = schedule({ id: "deps-weekly", cron: "0 3 * * 1", timeZone: "America/Denver", maxLate: "6d" });

// A standing Pool of runs: one deps run for each tick, and one run at a time.
export const machine = pool(dispatch("deps", { input: depsDoor, wait: true }), {
  id: "deps-weekly",
  standing: true,
  source: mondays,
  // A tick carries the key of its run.
  itemId: (tick) => tick.id,
  cap: 1,
  itemInput: (tick) => ({ dueAt: tick.at }),
});
