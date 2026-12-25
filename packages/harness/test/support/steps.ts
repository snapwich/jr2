// jr2's own steps for the tests (ADR-0075, ADR-0076, ADR-0080). The cut runs as the Harness runs it:
// each git command and each file op through a guest agent (`guestStepIO`), with the lock in memory.
// The guest agent shares this process's files, so a test's fixtures are where the cut looks. The
// apart rig (`apartChildren`) proves the cut where they are not.

import type { ChildPolicy } from "../../src/guest/children.ts";
import { cut as cutIn, type CutAnswer, type CutPaths, type CutRequest } from "../../src/repo/cut.ts";
import { guestStepIO } from "../../src/repo/step-io.ts";
import { testChildren } from "./children.ts";

let shared: ChildPolicy | undefined;

/** The guest agent of this test process's steps: one, started at the first use. */
export function stepChildren(): ChildPolicy {
  if (shared === undefined) {
    shared = testChildren();
    const s = shared;
    process.on("exit", () => s.spawner.close());
  }
  return shared;
}

/** The cut as the Harness runs it: see the comment at the top. */
export function cut(req: CutRequest, paths: CutPaths): Promise<CutAnswer> {
  return cutIn(req, paths, guestStepIO(stepChildren()));
}
