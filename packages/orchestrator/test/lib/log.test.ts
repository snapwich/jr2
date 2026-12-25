// The Orchestrator's own log lines (ADR-0087): `jr2.orchestrator action=<word>`, made by
// `orchestratorLine`, socket-free. The form itself is held to the vectors in log-line.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorOf, orchestratorLine } from "../../src/lib/log.ts";
import { discoverChartFiles } from "../../src/chart/charts.ts";

const SRC = join(import.meta.dirname, "..", "..", "src");
/** The files that the Orchestrator shares with the Harness run in the Orchestrator's process too. */
const SHARED = join(SRC, "..", "..", "agent-protocol", "src");

test("a line is the family jr2.orchestrator, its action first, then its facts in their order", () => {
  assert.equal(
    orchestratorLine("save-failed", ["run", "r-1"], ["error", "Invalid string length"]),
    'jr2.orchestrator action=save-failed run=r-1 error="Invalid string length"',
  );
  assert.equal(
    orchestratorLine("delete-failed", ["run", "r-1"], ["workspace", "ws-a"], ["after", "stop"], ["msg", undefined]),
    "jr2.orchestrator action=delete-failed run=r-1 workspace=ws-a after=stop",
  );
});

test("a value cannot add a pair or a line: an error from a remote stays one quoted value", () => {
  const line = orchestratorLine("echo-failed", ["run", "r-1"], ["error", 'gone\njr2.orchestrator action=x msg="y"']);
  assert.equal(line.split("\n").length, 1);
  assert.equal(
    line,
    'jr2.orchestrator action=echo-failed run=r-1 error="gone\\njr2.orchestrator action=x msg=\\"y\\""',
  );
});

test("errorOf: the message of an Error, else the value as text", () => {
  assert.equal(errorOf(new Error("boom")), "boom");
  assert.equal(errorOf("SQLITE_BUSY"), "SQLITE_BUSY");
  assert.equal(errorOf(null), "null");
});

test("a Chart file that the Orchestrator ignores is a line of its log on stderr, with the file as a fact", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "jr2-log-"));
  await mkdir(join(root, "workflows", "charted"), { recursive: true });
  await writeFile(join(root, "workflows", "charted.ts"), "");
  await writeFile(join(root, "workflows", "charted", "notes.md"), "");
  const warned = t.mock.method(console, "warn", () => {});
  await discoverChartFiles(root);
  const lines = warned.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(
    lines[0]!,
    /^jr2\.orchestrator action=chart-ignore file=workflows\/charted\/notes\.md msg="workflows\/charted\/notes\.md: ignored \\u2014 /,
  );
});

test("no print site in src builds its line from a literal: each goes through the log line function", async () => {
  const files: string[] = [];
  for (const dir of [SRC, SHARED]) {
    const own = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".ts"));
    assert.ok(own.length > 0, `${dir} has source files`);
    files.push(...own.map((f) => join(dir, f)));
  }
  const found: string[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const m of text.matchAll(/\b(console\.(log|error|warn)|log|warn|print)\(\s*[`'"]/g)) {
      const at = text.slice(0, m.index).split("\n");
      // A comment that names a call is not a call.
      if (/^\s*(\/\/|\*)/.test(at[at.length - 1]!)) continue;
      found.push(`${file}:${at.length}: ${m[0]}`);
    }
  }
  assert.deepEqual(found, []);
});
