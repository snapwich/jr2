// Track B's rig (see `features/redteam/B.feature`): hold the converged Instance, and write what the
// plain probe scripts need (the namespace, this host's address as a pod reaches it).
import { Then } from "@cucumber/cucumber";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { kindHostAddress, type E2EWorld } from "../../steps/world.ts";

const LIVE = fileURLToPath(new URL("../../../tmp/redteam-v0.12.0/B/live/", import.meta.url));

Then(
  "Track B holds the Instance until its stop file exists",
  { timeout: 4 * 3600_000 },
  async function (this: E2EWorld): Promise<void> {
    await mkdir(LIVE, { recursive: true });
    await rm(`${LIVE}${process.env.RT_B_STOP ?? "stop"}`, { force: true });
    await writeFile(
      `${LIVE}${process.env.RT_B_ENV ?? "env"}.json`,
      JSON.stringify({ namespace: this.namespace, host: await kindHostAddress() }),
    );
    while (!existsSync(`${LIVE}${process.env.RT_B_STOP ?? "stop"}`)) await sleep(2_000);
  },
);
