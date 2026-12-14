// The @model tier's guest harness axis (ADR-0066, ADR-0086): one run of the tier, chosen at run time,
// where the claim workflows' Sandbox seats run Claude Code as their guest harness. The claims are
// the same workflows; `JR2_MODEL_GUEST_HARNESS=claude-code` selects the axis. Pure, so a unit test
// pins each piece without a cluster or a model.
//
//   - Only the scenarios tagged `@claude-code` run on the axis: the recipe adds the tag, and a
//     scenario without it fails at its start (`scenarioRefusal`), so a run by hand that forgot the
//     tag does not file a cell of jr2's own engine under the key of the guest harness.
//   - A guest harness needs a model on Anthropic Messages (ADR-0086). With a profile on another API,
//     the recipe prints a `skipped:` line before it starts anything (`guestSkipLine`).
//   - The run never mixes with a run of jr2's own engine on the same model: its scorecard cells, its
//     usage lines, its trial folders and its ledger are keyed apart (`modelKeyOf`).
//
//   node features/lib/model-guest.ts skip --profile <path> --name <name>
//
// prints the skip line for the axis in `JR2_MODEL_GUEST_HARNESS`, or nothing, and exits 2 for a value
// that names no guest harness.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { printedLine, untimed } from "./model-said.ts";

/** The guest harnesses that the tier can run. Claude Code is the only one (ADR-0086). */
export const GUEST_HARNESSES = ["claude-code"] as const;
export type GuestHarnessName = (typeof GUEST_HARNESSES)[number];

/** The API that a guest harness needs (ADR-0086). */
export const GUEST_HARNESS_API = "anthropic-messages";

/** The variable that selects the axis. */
export const GUEST_HARNESS_ENV = "JR2_MODEL_GUEST_HARNESS";

/** The guest harness that `env` selects, or `undefined` for jr2's own engine. An empty value is no
 * axis. A value that names no guest harness throws: a typo must not run the tier on jr2's engine.
 * A space in the value is no guest harness too: the recipe passes the raw value to `--tags`. */
export function guestHarnessOf(env: Record<string, string | undefined>): GuestHarnessName | undefined {
  const value = env[GUEST_HARNESS_ENV];
  if (!value) return undefined;
  if ((GUEST_HARNESSES as readonly string[]).includes(value)) return value as GuestHarnessName;
  throw new Error(
    `${GUEST_HARNESS_ENV}=${value} names no guest harness: the tier runs ${GUEST_HARNESSES.join(", ")}, or ` +
      `jr2's own engine when the variable is not set`,
  );
}

/**
 * The model's key: the scorecard's, the usage ledger's, the trial folders' and the ledger file's
 * name in `model-baselines/`. `<id>--<model>`, `/` spelled `--`; on the axis, `+<guest harness>`
 * after it, so that a run of Claude Code and a run of jr2's engine on one model never share a cell,
 * a window or an anchor.
 */
export function modelKeyOf(profile: { id: string; model: string }, guest?: GuestHarnessName): string {
  const key = `${profile.id}--${profile.model.replaceAll("/", "--")}`;
  return guest === undefined ? key : `${key}+${guest}`;
}

/** The tag that selects the scenarios of a guest harness. */
export const guestTag = (guest: GuestHarnessName): string => `@${guest}`;

/**
 * The `skipped:` line of a profile that a guest harness cannot run on, or `undefined`. The recipe
 * prints it and exits 0 before it starts anything, as it does for an endpoint that does not answer:
 * never silent, never a pass.
 */
export function guestSkipLine(
  profile: { api: string },
  name: string,
  guest: GuestHarnessName | undefined,
): string | undefined {
  if (guest === undefined || profile.api === GUEST_HARNESS_API) return undefined;
  return (
    `skipped: the guest harness ${guest} needs a model on Anthropic Messages (${GUEST_HARNESS_API}), and profile ` +
    `${name} is on ${profile.api} (ADR-0086) — the @model tier did not run`
  );
}

/**
 * Why a scenario does not run on the axis, or `undefined`: on the axis, a scenario must carry the
 * guest harness's tag. `@warm` is a converge with no trial, and runs on each axis.
 */
export function scenarioRefusal(tags: readonly string[], guest: GuestHarnessName | undefined): string | undefined {
  if (guest === undefined || tags.includes(guestTag(guest)) || tags.includes("@warm")) return undefined;
  return (
    `${GUEST_HARNESS_ENV}=${guest} runs only the scenarios tagged ${guestTag(guest)}, and this one is not: ` +
    `run the tier with \`just e2e-model\`, or add \`--tags ${guestTag(guest)}\``
  );
}

/**
 * True when a trial's kept conversation shows that `guest` ran a Turn of the run `runId`: the
 * Harness prints `[<agent>] [<iid>] [guest harness] <name> <version>, ...` at the start of each Turn
 * of a guest harness (ADR-0086). On the axis a trial with no such line ran on jr2's own engine, and
 * a cell keyed `+<guest>` must not count it, so the trial is a miss: "never mixes" holds by what
 * the trial printed, not only by the configuration.
 */
export function guestRanIn(kept: string, runId: string, guest: GuestHarnessName): boolean {
  return kept.split("\n").some((l) => {
    const p = printedLine(untimed(l));
    return p !== undefined && p.iid.startsWith(`${runId}/`) && p.rest.startsWith(`[guest harness] ${guest} `);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { profile: { type: "string" }, name: { type: "string" } },
  });
  if (positionals[0] !== "skip" || !values.profile || !values.name) {
    console.error("usage: model-guest.ts skip --profile <path> --name <name>");
    process.exit(2);
  }
  let guest: GuestHarnessName | undefined;
  try {
    guest = guestHarnessOf(process.env);
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    process.exit(2);
  }
  const profile = JSON.parse(readFileSync(values.profile, "utf8")) as { api: string };
  const line = guestSkipLine(profile, values.name, guest);
  if (line !== undefined) console.log(line);
}
