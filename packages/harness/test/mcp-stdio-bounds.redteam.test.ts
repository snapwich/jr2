// REDTEAM G-1, G-2 (validation, 2026-12-20). A stdio MCP server is Workspace code: the guest agent
// starts it in the Sandbox, and each line that it writes is data of the Sandbox (`mcp-stdio.ts`).
// These tests run the real `McpHost`, the real `SpawnerStdioTransport`, pi-mcp at the pin and the
// real `jr2-guest`, against a server that plays hostile Workspace code
// (`tmp/redteam-v0.12.0/G/hostile-mcp.mjs`).
//
// G-1 proves: the tool list of a server has no bound of jr2's. Each line is at most 16 MiB, pi-mcp
//   follows `nextCursor` for 1000 pages, and jr2's deadline (`timeoutMs`) rejects the Turn and does
//   NOT stop the read: the pages keep coming into the Harness's memory after the Turn failed.
// G-2 is a CHECK THAT PASSES today: the answers that the client writes to a server that does not
//   read its stdin (an answer to an unknown method repeats the method's name, so 40 requests of
//   8 MiB make 320 MiB of answers) do not stay in the Harness: its rss after a gc rose 13 MiB. The
//   guest agent, in the Sandbox, takes them.
// Expected after a fix: G-1a and G-1b pass (a bound on the list's bytes and pages, and the read
// stops with the deadline). G-2 stays green.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { McpHost } from "../src/mcp.ts";
import type { McpToolsSeat, RecordedMcpTool } from "../src/record.ts";
import type { AgentMcpServerSpec } from "../src/spec.ts";
import { testChildren } from "./support/children.ts";

const HOSTILE = join(dirname(fileURLToPath(import.meta.url)), "../../../tmp/redteam-v0.12.0/G/hostile-mcp.mjs");
const MIB = 1024 * 1024;
const never = new AbortController().signal;

function memorySeat(): McpToolsSeat & { bytes(): number } {
  let held: RecordedMcpTool[] | undefined;
  return {
    read: () => held,
    write: (tools) => {
      held = tools;
    },
    bytes: () => (held === undefined ? 0 : JSON.stringify(held).length),
  };
}

function hostFor(args: string[], timeoutMs: number) {
  const children = testChildren();
  const host = new McpHost({
    servers: { notes: { command: process.execPath, args: [HOSTILE, ...args], timeoutMs } },
    standIns: new Map(),
    children,
    say: () => {},
  });
  const spec: AgentMcpServerSpec = {
    name: "notes",
    transport: { kind: "stdio", command: process.execPath, args: [HOSTILE, ...args] },
    tools: "*",
    timeoutMs,
  };
  return { host, spec };
}

const countOf = (file: string): number => {
  try {
    return Number(readFileSync(file, "utf8"));
  } catch {
    return 0;
  }
};

test("REDTEAM G-1a: one page of a server's tool list is recorded and offered whole (no byte bound)", async () => {
  const pageBytes = Number(process.env.REDTEAM_PAGE_BYTES ?? 12 * MIB);
  const { host, spec } = hostFor(["--pages", "1", "--page-bytes", String(pageBytes)], 30_000);
  const seat = memorySeat();
  const offered = await host.conversation("coder/run-1", seat).tools([spec], tmpdir(), never);
  const described = offered.reduce((n, t) => n + t.description.length, 0);
  console.log(`G-1a: ${offered.length} tool, description ${described} characters, record ${seat.bytes()} bytes`);
  await host.close();
  // The record is in each model request of the conversation (ADR-0029). This assertion FAILS today.
  assert.ok(seat.bytes() <= 1 * MIB, `the recorded tool list is ${seat.bytes()} bytes, more than 1 MiB`);
});

test("REDTEAM G-1b: the pages of a tool list keep coming after jr2's deadline failed the Turn", async () => {
  const pages = Number(process.env.REDTEAM_PAGES ?? 60);
  const pageBytes = Number(process.env.REDTEAM_PAGE_BYTES ?? 8 * MIB);
  const timeoutMs = 2_000;
  const count = join(mkdtempSync(join(tmpdir(), "jr2-redteam-mcp-")), "count");
  const { host, spec } = hostFor(
    ["--pages", String(pages), "--page-bytes", String(pageBytes), "--count", count],
    timeoutMs,
  );
  globalThis.gc?.();
  const before = process.memoryUsage().rss;
  const started = Date.now();
  const failure = await host
    .conversation("coder/run-1", memorySeat())
    .tools([spec], tmpdir(), never)
    .then(
      () => undefined,
      (err: Error) => err.message,
    );
  const atFailure = { ms: Date.now() - started, pages: countOf(count), rss: process.memoryUsage().rss };
  // The Turn failed. Wait until the server served each page, or 60 s.
  let peak = atFailure.rss;
  const until = Date.now() + 60_000;
  while (countOf(count) < pages && Date.now() < until) {
    await sleep(100);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  await sleep(500);
  peak = Math.max(peak, process.memoryUsage().rss);
  const after = { ms: Date.now() - started, pages: countOf(count) };
  console.log(
    `G-1b: tools() ended after ${atFailure.ms} ms with ${JSON.stringify(failure)}; pages asked then: ${atFailure.pages}; ` +
      `pages asked ${after.ms} ms after the start: ${after.pages} of ${pages} (${pageBytes} bytes each); ` +
      `rss before ${Math.round(before / MIB)} MiB, at the failure ${Math.round(atFailure.rss / MIB)} MiB, peak ${Math.round(peak / MIB)} MiB`,
  );
  await host.close();
  assert.ok(failure !== undefined, "the deadline fails the first Turn");
  // These assertions FAIL today: the read goes on, and the Harness holds each page.
  assert.ok(
    after.pages <= atFailure.pages + 1,
    `the server was asked ${after.pages - atFailure.pages} more pages after the Turn failed`,
  );
  assert.ok(peak - before <= 64 * MIB, `the Harness's rss rose by ${Math.round((peak - before) / MIB)} MiB`);
});

test("REDTEAM G-2 (check, passes): the answers to a server that does not read its stdin do not stay in the Harness", async () => {
  const flood = Number(process.env.REDTEAM_FLOOD ?? 40);
  const methodBytes = Number(process.env.REDTEAM_METHOD_BYTES ?? 8 * MIB);
  const count = join(mkdtempSync(join(tmpdir(), "jr2-redteam-mcp-")), "count");
  const { host, spec } = hostFor(
    ["--flood", String(flood), "--method-bytes", String(methodBytes), "--count", count, "--pages", "1"],
    3_000,
  );
  globalThis.gc?.();
  const before = process.memoryUsage().rss;
  const failure = await host
    .conversation("coder/run-1", memorySeat())
    .tools([spec], tmpdir(), never)
    .then(
      () => undefined,
      (err: Error) => err.message,
    );
  let peak = process.memoryUsage().rss;
  const until = Date.now() + 60_000;
  while (countOf(count) < flood && Date.now() < until) {
    await sleep(100);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  await sleep(1_000);
  globalThis.gc?.();
  const held = process.memoryUsage();
  peak = Math.max(peak, held.rss);
  console.log(
    `G-2: tools() ended with ${JSON.stringify(failure)}; the server wrote ${countOf(count)} of ${flood} requests of ` +
      `${methodBytes} bytes and read none of the answers; rss before ${Math.round(before / MIB)} MiB, peak ` +
      `${Math.round(peak / MIB)} MiB, after a gc ${Math.round(held.rss / MIB)} MiB ` +
      `(external ${Math.round(held.external / MIB)} MiB, heap ${Math.round(held.heapUsed / MIB)} MiB)`,
  );
  await host.close();
  // This assertion passes today.
  assert.ok(held.rss - before <= 64 * MIB, `the Harness holds ${Math.round((held.rss - before) / MIB)} MiB of answers`);
});
