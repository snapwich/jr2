// jr2's own steps for the tests (ADR-0075, ADR-0076, ADR-0080). With no env, the cut runs in this
// process with node's own fs and the flock program, as the confined child's program does
// (`localStepIO`). With `JR2_TEST_GUEST=1` it runs as the Harness runs it with a guest agent: each
// git command and each file op through a guest agent (`guestStepIO`), with the lock in memory. In
// that mode the guest agent shares this process's files, so a test's fixtures are where the cut
// looks. The apart rig (`apartChildren`) proves the cut where they are not.

import type { ChildPolicy } from "../../src/children.ts";
import { cut as cutIn, type CutAnswer, type CutPaths, type CutRequest } from "../../src/cut.ts";
import { guestStepIO } from "../../src/step-io.ts";
import { GUEST_MODE, testChildren } from "./children.ts";

let shared: ChildPolicy | undefined;

/** The guest agent of this test process's steps in guest mode: one, started at the first use. */
export function stepChildren(): ChildPolicy {
  if (shared === undefined) {
    shared = testChildren();
    const s = shared;
    process.on("exit", () => s.spawner.close());
  }
  return shared;
}

/** The cut as this run's mode runs it: see the comment at the top. */
export function cut(req: CutRequest, paths: CutPaths): Promise<CutAnswer> {
  return GUEST_MODE ? cutIn(req, paths, guestStepIO(stepChildren())) : cutIn(req, paths);
}
