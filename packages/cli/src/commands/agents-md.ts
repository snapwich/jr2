// `jr2 agents-md` (ADR-0072): set the jr2 block of the Instance's AGENTS.md to the block of the Kit
// that the Instance resolves, and nothing else. It is the verb of the `postinstall` script that
// `jr2 init` writes, so an install of a new Kit version brings the docs index of that version before
// an Assistant works and before the first `jr2 up`. A person runs it where no script ran.
//
// It runs in each install, so nothing that it finds in the Instance is an error: no AGENTS.md, no
// markers, a broken pair, a file that cannot be written and a Kit with no bundle all exit 0
// (`syncInstanceAgentsMd` says what there is to say). Only a folder that is in no Instance is
// refused: a package manager runs the script in the Instance folder, so that is a person in a wrong
// folder.
//
// It does not assert the Kit version (ADR-0056), as `jr2 version` does not: the block is a file of the
// Kit that the Instance resolves, this verb loads no code of the Instance, and an install that leaves
// two versions gets its refusal from the next verb that does. It loads no `.env` either (`cli.ts`).
//
// In a folder that resolves its Kit to a kit checkout, it does nothing: `templates/default` has the
// script too, each `pnpm install` of the checkout runs it, and the block is generated text that is
// never committed there. `jr2 up` still writes the block in such a folder, because a person asked.

import { parseCommand } from "../command-table.ts";
import { syncInstanceAgentsMd } from "../converge/agents-md.ts";
import { detectKitCheckout } from "../converge/build.ts";
import { resolvePackage } from "../kit-version.ts";
import type { Io } from "../output.ts";
import { findRoot } from "../root.ts";

export async function agentsMd(args: string[], io: Io): Promise<number> {
  parseCommand("agents-md", args);
  const root = findRoot(io.cwd);
  if (!root) throw new Error("not inside a jr2 instance — no jr2.config.ts found walking up from cwd");
  const kit = resolvePackage("@jr2/orchestrator", root);
  if (kit && (await detectKitCheckout(kit.root))) return 0;
  await syncInstanceAgentsMd(io, root);
  return 0;
}
