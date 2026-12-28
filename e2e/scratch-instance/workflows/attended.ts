// The same Workspace with a User Container (ADR-0005). The seat has a uid of its own, and shares `/work` with the Agent by
// the pod's work group alone: only the attach sets a default ACL, on the folder of a Repo Slot, and there is none here.

import { workspace } from "@jr2/orchestrator";
import { body, door } from "./_body.ts";

export const machine = workspace(body, { input: door, user: import.meta.resolve("../images/user") });
