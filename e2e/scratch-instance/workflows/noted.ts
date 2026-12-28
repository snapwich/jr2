// A Workspace with no Repo Slot and no User Container: each program that writes `/work` is of the Sandbox Image's container.

import { workspace } from "@jr2/orchestrator";
import { body, door } from "./_body.ts";

export const machine = workspace(body, { input: door });
