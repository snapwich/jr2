// Writes the JSON file of each dashboard of `DASHBOARDS` to `packages/orchestrator/dashboards/`
// (ADR-0087). Run it with `pnpm --filter @jr2/orchestrator dashboards` after a change to a
// dashboard's source, and commit the files. `test/telemetry/dashboards.test.ts` fails when a file is not what
// its source gives.

import { mkdir, writeFile } from "node:fs/promises";
import { DASHBOARDS } from "./index.ts";
import { fileName, fileText } from "./kit.ts";

const dir = new URL("../../dashboards/", import.meta.url);
await mkdir(dir, { recursive: true });
for (const d of DASHBOARDS) {
  await writeFile(new URL(fileName(d), dir), fileText(d));
  process.stdout.write(`wrote dashboards/${fileName(d)}\n`);
}
