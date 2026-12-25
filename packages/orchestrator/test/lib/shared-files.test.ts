// The files that `@jr2/orchestrator` and `@jr2/harness` share, byte for byte (ADR-0058, ADR-0087): the key and
// its certificate, the mutual TLS, and the log form. Neither package is a runtime dependency of the other (the
// Orchestrator is published, the Harness is an image), so each holds a copy, and this test holds
// the two copies equal. Change one, copy it to the other.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

for (const file of ["key-cert.ts", "pinned-tls.ts", "log-line.ts"]) {
  test(`${file} is the same in @jr2/orchestrator and @jr2/harness`, () => {
    const ours = readFileSync(join(here, "..", "..", "src", "lib", file), "utf8");
    const theirs = readFileSync(join(here, "..", "..", "..", "harness", "src", "lib", file), "utf8");
    assert.ok(
      ours === theirs,
      `packages/orchestrator/src/lib/${file} and packages/harness/src/lib/${file} differ: copy one to the other`,
    );
  });
}
