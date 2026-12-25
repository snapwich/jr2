// REDTEAM E-1 (validation, 2026-12-20). Proves: jr2's own `grep` Working tool bounds its answer to
// 200 LINES, and has no bound on the BYTES of a line. One call answers up to the 8 MiB of its
// `maxBuffer` to the model, the conversation and the engine part on the `conversations` volume.
// pi's `read` and `bash` answer at most 50 KB. Fixed: the answer has pi's grep's bounds, 50 KB and
// 500 characters a line (`working-tools.ts`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workingToolsFor } from "../../src/tools/working-tools.ts";
import { testChildren } from "../support/children.ts";

const work = mkdtempSync(join(tmpdir(), "jr2-redteam-grep-"));
// 150 lines, each 50 KiB and each a match: 7.5 MiB, below the tool's 8 MiB maxBuffer.
const line = `needle${"x".repeat(50 * 1024 - 7)}\n`;
writeFileSync(join(work, "bundle.min.js"), line.repeat(150));
const children = testChildren({ work });
const definition = { instructions: "test", model: "anthropic/claude-x" };

test("REDTEAM E-1: one grep call answers at most 64 KiB to the model, whatever its lines hold", async () => {
  const grep = workingToolsFor(definition, work, { children }).find((t) => t.name === "grep");
  assert.ok(grep);
  const result = await grep.execute("call-1", { pattern: "needle" } as never, undefined);
  const first = result.content[0];
  assert.ok(first && first.type === "text");
  console.log(`grep answer: ${first.text.length} characters`);
  // pi's own bound for a text answer of `read` and `bash` is 50 KB.
  assert.ok(first.text.length <= 64 * 1024, `the grep answer is ${first.text.length} characters, more than 64 KiB`);
});
