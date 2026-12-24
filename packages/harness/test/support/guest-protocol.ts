// The tools of the guest protocol's definition (ADR-0088), for the tests that run them.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The root of the checkout. */
export const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
/** The Go module of jr2's own programs. */
export const EFFECTOR_DIR = fileURLToPath(new URL("../../../../effector/", import.meta.url));

/** Why a test that needs Go does not run, or false. In CI it always runs, and fails when Go is absent. */
export function goMissing(): string | false {
  if (process.env.CI !== undefined && process.env.CI !== "") return false;
  return spawnSync("go", ["version"]).status === 0
    ? false
    : "`go` is not on the PATH: this comparison with the Go code runs in CI, and here when Go is installed";
}
