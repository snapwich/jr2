// The Queries that the test of the pod of a function runs (test/function/pod.test.ts).

import { CallError, http, jr2Setup, mcp, query, retry, type Calls } from "@jr2/orchestrator";
import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { z } from "zod";

const Any = z.any();
const read = { method: "GET", url: "https://example.com", idempotent: true } as const;
const uses = {
  runs: http({ ...read, input: z.object({ page: z.number() }) }),
  pull: http({ ...read, output: z.object({ title: z.string() }) }),
  large: http({ ...read, maxBody: 16 << 20 }),
  tool: mcp.call("tracker", "search", { reads: true }),
};
const of = (fn: (calls: Calls<typeof uses>, input: any) => Promise<any>, maxCalls?: number) =>
  query(fn, { output: Any, input: Any, uses, ...(maxCalls === undefined ? {} : { maxCalls }) });

export const machine = jr2Setup({
  actors: {
    pages: of(async (calls) => {
      const found: unknown[] = [];
      for (let page = 1; ; page++) {
        const { body, status } = await calls.runs({ page });
        const items = JSON.parse(body) as unknown[];
        if (items.length === 0) return { found, status };
        found.push(...items);
      }
    }),
    // One call with the options of the input, and what it gave or threw.
    one: of(async (calls, { name, options }) => {
      try {
        return { gave: await (calls as any)[name]({ page: 1 }, options) };
      } catch (error) {
        if (!(error instanceof CallError)) return { message: (error as Error).message };
        const { call, outcome, status, headers, body, reason } = error;
        return { threw: { call, outcome, status, headers, body, reason } };
      }
    }),
    title: of(async (calls) => (await calls.pull()).value.title.length),
    many: of(async (calls, { name, count }) => {
      await Promise.all(Array.from({ length: count }, () => (calls as any)[name]()));
      return "done";
    }),
    few: of(async (calls) => {
      for (;;) await calls.runs({ page: 1 });
    }, 2),
    again: of(async (calls) => (await retry(() => calls.runs({ page: 1 }))).status),
    pid: of(async () => process.pid),
    // What a function and its packages use of Node, in a pod that jr2-launch closed.
    node: of(async (_calls, { url }) => {
      const status = "/proc/self/status";
      const { stdout } = await promisify(execFile)("cat", [status]);
      const worker = await new Promise((resolve, reject) => {
        const code = 'require("node:worker_threads").parentPort.postMessage("a thread")';
        new Worker(code, { eval: true }).once("message", resolve).once("error", reject);
      });
      return {
        own: await readFile(status, "utf8"),
        child: stdout,
        worker,
        lookup: (await lookup("localhost")).address,
        interfaces: Object.keys(networkInterfaces()),
        fetched: await (await fetch(url)).text(),
      };
    }),
  },
}).createMachine({ id: "queries" });
