// The cut as a step of the Harness (ADR-0075, ADR-0076): with a guest agent, no Node of jr2's is in
// the Sandbox, so the exec of a `worktree()` runs here. Each git command and each file op of the cut
// goes through the guest agent (`guestStepIO`).
//
// How the Harness knows that an exec is the cut: the Orchestrator sets `step: "cut"` on the exec
// request of a `worktree()` alone (`effect.ts`, from the Effect's parts, never from its input), and
// only the Orchestrator reaches the exec route (ADR-0058). An Agent's `command` is a `command()`,
// whose request never has `step`, so it runs its argv in the Sandbox whatever that argv is: an
// argv that names `cut.ts` is not the cut. The request keeps the program's argv,
// `[node, cut.ts, <json>]`, so a Harness with the confined child runs it as before; the step reads
// the request from its last part.

import type { ChildPolicy } from "./children.ts";
import { cut, type CutPaths, type CutRequest } from "./cut.ts";
import type { ExecStep } from "./exec.ts";
import { guestStepIO } from "./step-io.ts";

/** The longest request of a cut that the step reads: the JSON of one `CutRequest`. */
const MAX_REQUEST = 64 * 1024;

/** The cut's step, over the guest agent of `children`. `paths` is the Sandbox's: a Custodian's
 * (`custodianCutPaths`), or a test's work folder and LFS programs. No default: the old pod's paths
 * name programs that a Sandbox of a Custodian does not have. */
export function cutStepOf(children: ChildPolicy, paths: CutPaths): ExecStep {
  return async (req, signal) => {
    const text = req.argv.length === 3 ? req.argv[2]! : undefined;
    if (text === undefined || text.length > MAX_REQUEST) {
      throw new Error("the cut's exec carries its request as the third part of its argv");
    }
    const request = JSON.parse(text) as unknown;
    if (typeof request !== "object" || request === null || Array.isArray(request)) {
      throw new Error("the cut's request is not an object");
    }
    const answer = await cut(request as CutRequest, paths, guestStepIO(children, { signal }));
    return JSON.stringify(answer);
  };
}
