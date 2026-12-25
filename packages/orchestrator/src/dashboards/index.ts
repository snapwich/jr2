// The dashboards that the Kit ships (ADR-0087), in the order of their links. `pnpm --filter
// @jr2/orchestrator dashboards` writes each one to `packages/orchestrator/dashboards/<uid>.json`,
// and `test/telemetry/dashboards.test.ts` checks each one. This module does nothing when it is imported.

import type { Dashboard } from "./kit.ts";
import { overview } from "./overview.ts";
import { reliability } from "./reliability.ts";
import { usage } from "./usage.ts";

/** Every dashboard of the Kit. */
export const DASHBOARDS: readonly Dashboard[] = [overview, usage, reliability];
