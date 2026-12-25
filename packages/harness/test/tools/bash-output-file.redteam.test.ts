// REDTEAM E-2 (validation, 2026-12-20). Proves: while one `bash` call runs, pi writes the WHOLE
// output of the command to a file in the Harness's own TMPDIR, with no bound on its size, and pi's
// `bash` has no default timeout. `OutputFolder.prune` runs only after a call ends, and it keeps the
// newest file. In a Custodian that TMPDIR is `/tmp` of the `harness` container: the emptyDir
// `harness-tmp`, on the node's disk, with sizeLimit 1Gi (packages/operator/internal/workspace/compose.go).
// Past a sizeLimit the kubelet evicts the pod. So a command of the Workspace that prints more than
// 1 GiB can evict the Workspace's Custodian (`harness`, `proxy` and `effector`).
// Fixed: the output goes to pi through `OutputBound` (`output-folder.ts`), so the file in the
// Harness's TMPDIR holds at most `OUTPUT_COPY_BYTES` (32 MiB) while the call runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workingToolsFor } from "../../src/tools/working-tools.ts";
import { testChildren } from "../support/children.ts";

const BYTES = Number(process.env.REDTEAM_BYTES ?? 300 * 1024 * 1024);
const BOUND = 64 * 1024 * 1024;

test("REDTEAM E-2: one bash call writes a bounded part of its output to the Harness's TMPDIR", async () => {
  const work = mkdtempSync(join(tmpdir(), "jr2-redteam-bash-work-"));
  const children = testChildren({ work });
  // The Harness's own output folder: this process's TMPDIR, as `useOutputDir` sets it.
  const harnessTmp = mkdtempSync(join(tmpdir(), "jr2-redteam-bash-harness-tmp-"));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = harnessTmp;
  let peak = 0;
  let peakRss = 0;
  const sizeNow = (): number =>
    readdirSync(harnessTmp).reduce((sum, name) => {
      try {
        return sum + statSync(join(harnessTmp, name)).size;
      } catch {
        return sum;
      }
    }, 0);
  const poll = setInterval(() => {
    peak = Math.max(peak, sizeNow());
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 50);
  try {
    const bash = workingToolsFor({ instructions: "t", model: "anthropic/claude-x" }, work, { children }).find(
      (t) => t.name === "bash",
    );
    assert.ok(bash);
    const started = Date.now();
    // No `timeout` argument: pi's `bash` has no default.
    const result = await bash.execute(
      "call-1",
      { command: `head -c ${BYTES} /dev/zero | tr '\\0' 'x'` } as never,
      undefined,
    );
    peak = Math.max(peak, sizeNow());
    const first = result.content[0];
    const answer = first && first.type === "text" ? first.text.length : -1;
    console.log(
      `command output: ${BYTES} bytes; peak bytes in the Harness's TMPDIR: ${peak}; ` +
        `answer to the model: ${answer} characters; ${Date.now() - started} ms; peak rss of this process: ${peakRss}`,
    );
    assert.ok(peak <= BOUND, `the Harness's TMPDIR held ${peak} bytes of one call's output, more than ${BOUND}`);
  } finally {
    clearInterval(poll);
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
});
