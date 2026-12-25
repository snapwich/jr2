// REDTEAM E-4 (validation, 2026-12-20). Proves: `runIn` (`children.ts`) stops a process with SIGTERM
// alone, and then waits for its exit with no bound: it never sends SIGKILL. The `grep` and `find`
// Working tools start `rg`, `grep` and `find` by NAME on the domain's PATH, and give no timeout. So a
// program of that name that ignores SIGTERM holds the tool call after the Turn's abort, for ever.
// (`bash` is not affected: `shell.ts` stops its group with SIGKILL.)
// Expected after a fix: SIGKILL after a short grace, so that the call ends in a bounded time.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { workingToolsFor } from "../../src/tools/working-tools.ts";
import { testChildren } from "../support/children.ts";

test("REDTEAM E-4: a program named rg that ignores SIGTERM holds a grep call after its abort", async () => {
  const work = mkdtempSync(join(tmpdir(), "jr2-redteam-runin-work-"));
  const bin = mkdtempSync(join(tmpdir(), "jr2-redteam-runin-bin-"));
  // The image's (or a writable PATH folder's) `rg`: it ignores SIGTERM and stays for 30 s.
  writeFileSync(join(bin, "rg"), "#!/bin/sh\ntrap '' TERM\nsleep 30 &\nwait\nsleep 30\n");
  chmodSync(join(bin, "rg"), 0o755);
  const children = testChildren({ work, env: { PATH: `${bin}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}` } });
  const grep = workingToolsFor({ instructions: "t", model: "anthropic/claude-x" }, work, { children }).find(
    (t) => t.name === "grep",
  );
  assert.ok(grep);
  const abort = new AbortController();
  let settled: string | undefined;
  const started = Date.now();
  const call = grep.execute("call-1", { pattern: "x" } as never, abort.signal).then(
    () => (settled = "answered"),
    (err: Error) => (settled = `threw: ${err.message.slice(0, 80)}`),
  );
  await sleep(500);
  abort.abort(); // the Turn's abort (a sweep, a stop of the Harness)
  await Promise.race([call, sleep(8_000)]);
  console.log(
    `E-4: ${Date.now() - started} ms after the start, 7.5 s after the abort: the call ${settled ?? "has NOT ended"}`,
  );
  assert.notEqual(settled, undefined, "8 s after the abort, the grep call has not ended: runIn sent SIGTERM and waits");
});
