// REDTEAM G-1, G-2 (validation, 2026-12-20). A stdio MCP server is Workspace code: the guest agent
// starts it in the Sandbox, and each line that it writes is data of the Sandbox (`mcp-stdio.ts`).
// These tests run the real `McpHost`, the real `SpawnerStdioTransport`, pi-mcp at the pin and the
// real `jr2-guest`, against a server that plays hostile Workspace code (`fixtures/hostile-mcp.mjs`).
//
// G-1 proves: the tool list of a server has no bound of jr2's. Each line is at most 16 MiB, pi-mcp
//   follows `nextCursor` for 1000 pages, and jr2's deadline (`timeoutMs`) rejects the Turn and does
//   NOT stop the read: the pages keep coming into the Harness's memory after the Turn failed.
// G-2 is a CHECK THAT PASSES today: the answers that the client writes to a server that does not
//   read its stdin (an answer to an unknown method repeats the method's name, so 40 requests of
//   8 MiB make 320 MiB of answers) do not stay in the Harness: its rss after a gc rose 13 MiB. The
//   guest agent, in the Sandbox, takes them.
// Fixed: jr2 reads the list itself (`mcp.ts` `listTools`), at most 100 pages and 8 MiB, and its
// deadline cancels the page in flight and asks for no other. A list past a bound fails the first
// Turn with jr2's words (G-1a); no page comes after the Turn failed (G-1b). G-2 stays green.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { McpHost } from "../../src/mcp/mcp.ts";
import type { McpToolsSeat, RecordedMcpTool } from "../../src/engine/record.ts";
import type { AgentMcpServerSpec } from "../../src/wire/spec.ts";
import { testChildren } from "../support/children.ts";

// A full collection, with no flag on the command line: `globalThis.gc` is not there under a plain `node --test`, and a
// figure with no collection before it counts garbage.
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const HOSTILE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "hostile-mcp.mjs");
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

test("REDTEAM G-1a: a tool list larger than its bound fails the first Turn, and nothing is recorded", async () => {
  const pageBytes = Number(process.env.REDTEAM_PAGE_BYTES ?? 12 * MIB);
  const { host, spec } = hostFor(["--pages", "1", "--page-bytes", String(pageBytes)], 30_000);
  const seat = memorySeat();
  const failure = await host
    .conversation("coder/run-1", seat)
    .tools([spec], tmpdir(), never)
    .then(
      () => undefined,
      (err: Error) => err.message,
    );
  console.log(`G-1a: tools() ended with ${JSON.stringify(failure)}; record ${seat.bytes()} bytes`);
  await host.close();
  // The record is in each model request of the conversation (ADR-0029).
  assert.ok(seat.bytes() <= 1 * MIB, `the recorded tool list is ${seat.bytes()} bytes, more than 1 MiB`);
  assert.equal(failure, "the tool list of the MCP server notes is more than 8 MiB, so jr2 offers none of its tools");
});

test("REDTEAM G-1b: no page of a tool list comes after jr2's deadline failed the Turn", async () => {
  // Pages that each fit the bounds, slower than the deadline: the deadline ends the read.
  const pages = Number(process.env.REDTEAM_PAGES ?? 60);
  const pageBytes = Number(process.env.REDTEAM_PAGE_BYTES ?? 8 * 1024);
  const timeoutMs = 2_000;
  const count = join(mkdtempSync(join(tmpdir(), "jr2-redteam-mcp-")), "count");
  const { host, spec } = hostFor(
    ["--pages", String(pages), "--page-bytes", String(pageBytes), "--page-delay-ms", "100", "--count", count],
    timeoutMs,
  );
  gc();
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
  // The Turn failed. A server that is still asked answers each page in 100 ms: 5 s shows it.
  let peak = atFailure.rss;
  const until = Date.now() + Number(process.env.REDTEAM_WAIT_MS ?? 5_000);
  while (countOf(count) < pages && Date.now() < until) {
    await sleep(100);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  peak = Math.max(peak, process.memoryUsage().rss);
  const after = { ms: Date.now() - started, pages: countOf(count) };
  console.log(
    `G-1b: tools() ended after ${atFailure.ms} ms with ${JSON.stringify(failure)}; pages asked then: ${atFailure.pages}; ` +
      `pages asked ${after.ms} ms after the start: ${after.pages} of ${pages} (${pageBytes} bytes each); ` +
      `rss before ${Math.round(before / MIB)} MiB, at the failure ${Math.round(atFailure.rss / MIB)} MiB, peak ${Math.round(peak / MIB)} MiB`,
  );
  await host.close();
  assert.equal(failure, "notes did not answer: no answer in 2 s", "the deadline fails the first Turn");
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
  gc();
  const start = process.memoryUsage();
  const before = start.rss;
  // What the Harness holds is its heap and its buffers. The rss also counts pages that the allocator keeps after a
  // free, which on a loaded host is more than the bound, so the rss is printed and not asserted.
  const holds = (m: NodeJS.MemoryUsage) => m.heapUsed + m.external;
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
  // A buffer is freed after the collection that finds it, so one collection is not enough. Answers that the Harness
  // does hold stay through each of them.
  gc();
  for (let i = 0; i < 50 && holds(process.memoryUsage()) - holds(start) > 32 * MIB; i++) {
    await sleep(100);
    gc();
  }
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
  assert.ok(
    holds(held) - holds(start) <= 64 * MIB,
    `the Harness holds ${Math.round((holds(held) - holds(start)) / MIB)} MiB of answers`,
  );
});
