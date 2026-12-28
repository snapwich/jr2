---
title: Run a Workflow on a schedule
description: Make a standing Pool over a Schedule, which starts one run of a Workflow at each due time.
---

Start one run of a [Workflow](../reference/glossary.md#workflow) at each due time of a cron expression, such as 03:00
each Monday.

The example has two Workflows. The Workflow `deps-weekly` is a standing [Pool](../reference/glossary.md#pool) of runs
over a [Schedule](../reference/glossary.md#schedule). The Schedule gives one item, a tick, for each due time, and the
Pool starts one run of `deps` for each tick. A `deps` run waits at a [Gate](../reference/glossary.md#gate) until a
person checks the dependencies. A Workflow of your own usually has an [Agent](../reference/glossary.md#agent) there.

## Write the Workflow of one tick

Save `workflows/deps.ts`. Its door takes the due time of one tick:

<<< @/examples/guides/run-a-workflow-on-a-schedule/workflows/deps.ts

## Write the standing Pool

Save `workflows/deps-weekly.ts`:

<<< @/examples/guides/run-a-workflow-on-a-schedule/workflows/deps-weekly.ts

- [`schedule()`](../reference/authoring-surface/schedule.md) makes the Schedule. Each of its four fields is required.
- `cron` is an expression of 5 fields: minute, hour, day of month, month and day of week.
- `timeZone` is the IANA time zone in which jr2 reads the expression.
- A tick is `{ id, at }`. `at` is the due time in UTC, such as `2026-12-28T10:00:00Z`. `id` is the `id` of the Schedule,
  `@`, and `at`.
- `itemId` gives the `id` of the tick, which is the key of its run. Thus a tick never starts two runs.
- `cap: 1` permits one live run. A tick that comes while a run is live waits until that run ends.
- `standing: true`: jr2 starts the run of the Pool, and keeps one live run of it.

## Choose maxLate

`maxLate` says how late a tick can start. The Pool gets only the latest due tick, and only while that tick is not older
than `maxLate`. The table shows the example with two values:

| What occurs                                               | `maxLate: "1h"`                   | `maxLate: "6d"`                                    |
| --------------------------------------------------------- | --------------------------------- | -------------------------------------------------- |
| The Orchestrator is up at 03:00 on Monday.                | A run starts at 03:00.            | A run starts at 03:00.                             |
| The Orchestrator is down until 09:00 on Monday.           | No run starts this week.          | A run starts at 09:00.                             |
| You publish the Workflow for the first time on Wednesday. | The first run starts next Monday. | A run starts at once, for the tick of last Monday. |
| The Orchestrator is down for a month.                     | No run starts for the past ticks. | One run starts, for the latest tick.               |

A Schedule cannot tell a tick that the Orchestrator missed from a tick that came before the first publish. Thus one
value sets rows 2 and 3. Use a short value when a late run is worse than no run. Use a long value when each period needs
its run, for example on a laptop that sleeps at night.

## Converge

```sh
jr2 up
```

<!-- output: not run -->

```text
…
standing: deps-weekly → deps
…
standing deps-weekly → deps: live, run 5b0c2a6e-8f1d-4c3a-9e7b-2d4f6a8c0e12, 0 held items
…
```

jr2 starts the run of `deps-weekly` at this publish. Your run id is different. The Pool asks its Schedule each minute,
so a run of `deps` starts at most one minute after its tick.

## Follow the runs

[`jr2 runs`](../reference/cli.md#runs) lists the run of `deps` for each tick.
[`jr2 status <run id>`](../reference/cli.md#status) of that run prints, in its `dispatched by:` line, the run of the
Pool and the key of the tick, such as `deps-weekly@2026-12-28T10:00:00Z`. `<run id>` is the id of the `deps` run.

- **To start a run before its time**, start the Workflow yourself with [`jr2 run`](../reference/cli.md#run). This run
  has no key of a tick, so the next tick starts a run of its own:

  ```sh
  jr2 run deps --input '{"dueAt":"2026-12-28T10:00:00Z"}'
  ```

- **A run that fails is not started again.** Its tick keeps its key. Start the Workflow yourself, as above.
- **To stop the Schedule for a time**, cancel the run of `deps-weekly`. A cancel of a standing Pool is a pause.
  `jr2 run deps-weekly` resumes it. After a resume, the Pool starts the latest tick if it is not older than `maxLate`.

## Rules

- `schedule()` refuses a Schedule with no `id`:
  `schedule(): it has no id — give the Schedule a name, such as "deps-weekly": it starts the key of each tick's run (ADR-0017)`
- `schedule()` refuses an expression that does not have 5 fields:
  `schedule("<id>"): its cron "<cron>" is not an expression of 5 fields (minute, hour, day of month, month, day of week), such as "0 3 * * 1": a Schedule has a resolution of one minute, so it takes no field for seconds and no name such as @weekly (ADR-0017)`
- `schedule()` refuses an expression of 5 fields that it cannot read:
  `schedule("<id>"): its cron "<cron>" does not parse: <reason> (ADR-0017)`
- `schedule()` refuses a Schedule with no `timeZone`:
  `schedule("<id>"): it has no timeZone: give the IANA time zone of the expression, such as "America/Denver" or "UTC" (ADR-0017)`
- `schedule()` refuses a time zone that it does not know:
  `schedule("<id>"): its timeZone "<time zone>" is not an IANA time zone, such as "America/Denver" or "UTC" (ADR-0017)`
- `schedule()` refuses a `maxLate` that is not a duration:
  `schedule("<id>"): its maxLate "<maxLate>" is not a duration — a number and m, h, d or w, such as "1h": how late a tick can start before the Pool drops it (ADR-0017)`
- `schedule()` refuses a `maxLate` shorter than 2 minutes:
  `schedule("<id>"): its maxLate "<maxLate>" is shorter than "2m": a parked Pool asks its Schedule each minute, so a shorter one can drop a tick before the Pool asks (ADR-0017)`
- `pool()` refuses a Schedule on a Pool that does not stand:
  ``pool("<id>"): a Schedule needs a standing Pool of runs (a dispatch(...) slot as its worker, and `standing: true`): a Pool that ends when it drains would end before the first tick (ADR-0017)``
- `pool()` refuses an `itemId` that does not give the `id` of the tick:
  ``pool("<id>"): its source is a Schedule, and a tick carries the key of its run: `itemId: (tick) => tick.id` (ADR-0017)``
- `jr2 up` refuses a `maxLate` that is not shorter than [`runs.retain`](../reference/config.md#runs). jr2 knows that a
  tick ran by the row of its run, and it keeps that row for `runs.retain`. When the config sets no `runs.retain`, the
  text in brackets is `"30d", the default`:
  `refusing: workflow "<workflow>": the Schedule "<id>" has maxLate "<maxLate>", which is not shorter than runs.retain ("<retain>") — jr2 knows that a tick ran by the row of its run, which it keeps for runs.retain after the run ends, so a tick that is still not too late then would start a second run: give the Schedule a shorter maxLate, or keep ended runs for longer in jr2.config.ts: runs: { retain: "<longer>" } (ADR-0017)`
- Two Schedules that dispatch to one Workflow have different ids. With one id, two ticks of the same time have one key,
  and thus one run.
- At a change to daylight saving time, a local time that does not exist is due one time, at the first time after it that
  exists. A local time that occurs two times is due one time, at the first.
- The other refusals of a standing Pool are in [Start a run for each alert](start-a-run-for-each-alert.md#rules).

## Read next

- [Pools and Sources](../concepts/pools-and-sources.md#a-schedule)
- [Durable runs](../concepts/durable-runs.md#history), for `runs.retain`
- [Start a run for each alert](start-a-run-for-each-alert.md), for a standing Pool that a Hook brings items to
- [Start a run from a run](start-a-run-from-a-run.md)
- Reference: [`schedule()`](../reference/authoring-surface/schedule.md),
  [`ScheduleSpec`](../reference/authoring-surface/type-schedulespec.md),
  [`Tick`](../reference/authoring-surface/type-tick.md), [`pool()`](../reference/authoring-surface/pool.md) and
  [`dispatch()`](../reference/authoring-surface/dispatch.md)
- [ADR-0017](../reference/decisions/0017-pool-over-a-source-port.md): a Schedule is the Source adapter for time
