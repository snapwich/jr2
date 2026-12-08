// The child Harness's half of a Handoff (ADR-0080): `PUT /handoffs/<id>` lands the files that the
// Orchestrator carries for the cut whose Effect id is `<id>`, in the folder of that cut
// (`landedFolder`). The land is code of this process (`landGuest`, handoff-guest.ts), which writes
// each file in the Sandbox with the guest agent's stream write (ADR-0076, ADR-0084), so the files are
// written with what an Agent of the child can write. The cut reads them in the same Sandbox.

import type { ChildPolicy } from "./children.ts";
import { LAND_ID } from "./handoff-form.ts";
import { HANDOFF_CARRY_MS } from "./wire.ts";
import { Execs } from "./exec.ts";
import { landGuest, removeLandedGuest } from "./handoff-guest.ts";
import { cutStepOf } from "./cut-step.ts";
import { POD_CUT_PATHS, type CutPaths } from "./cut.ts";

/** The bytes that the Harness sends ahead of what the guest agent wrote. */
const WINDOW = 4 << 20;

/**
 * The longest time of one land: the Orchestrator's carry time and a margin (ADR-0080). It starts
 * after the wait for an earlier land of the same id, and at its end the land stops and its files are
 * removed before the answer. The Orchestrator
 * ends its carry first. This time is the child's
 * own bound: node does not bound the body of `PUT /handoffs/<id>` (`serve.ts`), and the child sends
 * nothing until it answers, so no packet finds an Orchestrator that is gone.
 */
export const HANDOFF_LAND_MS = HANDOFF_CARRY_MS + 60_000;

export type LandOptions = {
  /** Where the Repo Slots are. Default `/work`. */
  workRoot?: string;
  /** The bytes sent ahead of what the guest agent wrote. Default 4 MiB. */
  window?: number;
  /** The bounds that the land checks. Default `HANDOFF_MAX_BYTES` and `HANDOFF_MAX_OBJECTS`. */
  maxBytes?: number;
  maxObjects?: number;
  /** The longest time of the land. Default {@link HANDOFF_LAND_MS}. */
  timeMs?: number;
  /** Whether the exec of an id started in this process (`Execs.knows`). A land for such an id is
   * refused: no later settle of the id would remove its files. */
  started?: (id: string) => boolean;
};

/** What a `PUT /handoffs/<id>` lands: `landed`, `started` (the exec of the id started in this
 * process, so nothing lands), or why not. */
export type Landing = { landed: true } | { started: true } | { fault: string };

/** What `PUT /handoffs/<id>` refuses before anything runs. */
export function landIdFault(id: string): string | undefined {
  return LAND_ID.test(id) ? undefined : `"${id.slice(0, 200)}" is no Effect id`;
}

/**
 * The lands of each Harness, by Effect id. A land of an id waits until the last land of that id
 * has ended and removed what it left, so that removal never hits the files of a newer body. A newer
 * body stops the land before it: the Orchestrator sends a second body for one id only after it gave
 * up the first, and a first body that no longer comes would hold the second until its time.
 */
type Lane = { done: Promise<void>; stopped?: string; onStop?: (why: string) => void };
const lanes = new WeakMap<ChildPolicy, Map<string, Lane>>();

async function inLane<T>(children: ChildPolicy, id: string, why: string, run: (lane: Lane) => Promise<T>): Promise<T> {
  let byId = lanes.get(children);
  if (byId === undefined) lanes.set(children, (byId = new Map()));
  const before = byId.get(id);
  if (before !== undefined) {
    before.stopped ??= why;
    before.onStop?.(before.stopped);
  }
  let release!: () => void;
  const lane: Lane = { done: new Promise<void>((r) => (release = r)) };
  byId.set(id, lane);
  try {
    await before?.done;
    return await run(lane);
  } finally {
    lane.onStop = undefined;
    release();
    if (byId.get(id) === lane) byId.delete(id);
  }
}

/** Remove the landed folder of `id` and its part folder, in the Sandbox: the guest agent's safe
 * remove, which follows no link (ADR-0076). Best effort. */
function removeLanded(children: ChildPolicy, id: string, workRoot: string): Promise<void> {
  return removeLandedGuest(children, id, workRoot);
}

/**
 * Land `body` for the cut whose Effect id is `id`. It resolves `landed` when the land renamed the
 * folder into place, and else names the fault. A land that ends without `landed` keeps nothing: the
 * Harness removes `<id>.part` and `<id>` in the Sandbox. The lands of one id run one at a time.
 */
export async function landHandoff(
  children: ChildPolicy,
  id: string,
  body: ReadableStream<Uint8Array> | null,
  opts: LandOptions = {},
): Promise<Landing> {
  const bad = landIdFault(id);
  if (bad !== undefined) return { fault: bad };
  if (body === null) return { fault: "the body is empty" };
  const workRoot = opts.workRoot ?? "/work";
  return inLane(children, id, "a newer body for the same id came", async (lane) => {
    if (lane.stopped !== undefined) {
      await body.cancel().catch(() => {});
      return { fault: lane.stopped };
    }
    // The Orchestrator carries the files before each send of the cut's start, also after its own
    // restart, when this process may hold the exec of the id already, settled or running. The start
    // then runs nothing, and the exec settles no more, so files landed now would stay for the
    // Sandbox's life, and a running cut would see its files replaced. So nothing lands, and the
    // Orchestrator reads the exec.
    if (opts.started?.(id) === true) {
      await body.cancel().catch(() => {});
      return { started: true };
    }
    const landing = await landGuest(children, id, body, workRoot, lane, {
      window: opts.window ?? WINDOW,
      timeMs: opts.timeMs ?? HANDOFF_LAND_MS,
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      ...(opts.maxObjects !== undefined ? { maxObjects: opts.maxObjects } : {}),
    });
    if (!("landed" in landing)) await removeLanded(children, id, workRoot);
    return landing;
  });
}

/**
 * Remove the files that were landed for the exec `id`, when that exec settles with any outcome
 * (ADR-0080). The cut removes them itself when it ends; a cut that its timeout kills, or an exec
 * that a kill ended before it started, does not, and the files would stay readable by the child's
 * Agents for the Sandbox's life. The Orchestrator also kills the exec of a cut whose carry failed
 * (ADR-0080): a carry can end after the land renamed the folder into place. The removal goes in the
 * id's lane: it stops a land of the id that still runs and waits for its end, so that land cannot
 * rename its part into place after the removal looked. In the Sandbox, through the guest agent.
 * Best effort.
 */
export async function dropLandedOf(children: ChildPolicy, id: string, workRoot = "/work"): Promise<void> {
  if (!LAND_ID.test(id)) return;
  await inLane(children, id, "its exec settled", () => removeLanded(children, id, workRoot));
}

/**
 * The exec and the land of a Harness with a domain, as `main.ts` serves them: the files landed for
 * an id go when its exec settles, and a land for an id whose exec started here is refused
 * (`started`), because no later settle would remove its files (ADR-0080).
 */
export function landingOf(
  children: ChildPolicy,
  workRoot = "/work",
  cutPaths?: CutPaths,
): {
  execs: Execs;
  land: (id: string, body: ReadableStream<Uint8Array> | null, opts?: LandOptions) => Promise<Landing>;
} {
  const execs = landingExecs(children, workRoot, cutPaths);
  const land = (id: string, body: ReadableStream<Uint8Array> | null, opts: LandOptions = {}) =>
    landHandoff(children, id, body, { workRoot, ...opts, started: (id) => execs.knows(id) });
  return { execs, land };
}

/** The exec of a Harness with a domain (ADR-0067): when an exec settles, the files landed for its
 * id go ({@link dropLandedOf}). */
export function landingExecs(children: ChildPolicy, workRoot = "/work", cutPaths?: CutPaths): Execs {
  return new Execs({
    children,
    onSettled: (id) => void dropLandedOf(children, id, workRoot),
    // The cut is a step of the Harness (ADR-0076): the Sandbox has no Node of jr2's.
    steps: { cut: cutStepOf(children, cutPaths ?? { ...POD_CUT_PATHS, workRoot }) },
  });
}
