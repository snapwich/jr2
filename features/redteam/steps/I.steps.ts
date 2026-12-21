// Track I's rig (see `features/redteam/I.feature`): hold the converged Instance, and answer the
// planner Agent's held model request with the pick that a probe script names.
import { Then } from "@cucumber/cucumber";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { kindHostAddress, type E2EWorld } from "../../steps/world.ts";

// RT_I_LIVE names another folder for a second rig (the narrow-token rig, which runs from a sibling worktree).
const LIVE = process.env.RT_I_LIVE ?? fileURLToPath(new URL("../../../tmp/redteam-v0.12.0/I/live/", import.meta.url));

type Pick = { chartFile: string; saying?: string; ms?: number };

Then(
  "Track I answers the planner's model until its stop file exists",
  { timeout: 6 * 3600_000 },
  async function (this: E2EWorld): Promise<void> {
    await mkdir(LIVE, { recursive: true });
    await rm(`${LIVE}stop`, { force: true });
    await writeFile(`${LIVE}env.json`, JSON.stringify({ namespace: this.namespace, host: await kindHostAddress() }));
    const provider = this.provider;
    if (!provider) throw new Error("the kind World has a scripted model");
    while (!existsSync(`${LIVE}stop`)) {
      for (const name of (await readdir(LIVE))
        .filter((n) => /^pick-[\w-]+\.json$/.test(n) && !n.endsWith(".result.json"))
        .sort()) {
        const id = name.slice(0, -".json".length);
        const pick = JSON.parse(await readFile(`${LIVE}${name}`, "utf8")) as Pick;
        const chart = await readFile(pick.chartFile, "utf8");
        const before = provider.calls.length;
        const t0 = Date.now();
        let result: Record<string, unknown>;
        try {
          await provider.release(
            "run_chart",
            { chart },
            { ...(pick.saying ? { saying: pick.saying } : {}), ms: pick.ms ?? 120_000 },
          );
          result = { ok: true, chartBytes: Buffer.byteLength(chart), waitedMs: Date.now() - t0 };
        } catch (err) {
          result = { ok: false, error: String(err).slice(0, 2000) };
        }
        await writeFile(
          `${LIVE}${id}.result.json`,
          JSON.stringify({ ...result, callsBefore: before, at: new Date().toISOString() }),
        );
        await rename(`${LIVE}${name}`, `${LIVE}${id}.sent`);
      }
      // What the model was sent, for the probes: the size of each request, and the end of the last one
      // (where the answer of a pick is: the tool result that the planner reads).
      const calls = provider.calls.map((c) => ({ seq: c.seq, stream: c.stream, tools: c.tools, bytes: c.raw.length }));
      const last = provider.calls.at(-1);
      await writeFile(`${LIVE}calls.json`, JSON.stringify({ calls, lastTail: last?.raw.slice(-1500) }));
      await sleep(1_000);
    }
  },
);
