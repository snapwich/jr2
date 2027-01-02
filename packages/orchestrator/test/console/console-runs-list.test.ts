// The reads of the Runs page (console/runs-list.ts): which queries of `GET /runs` a filter makes, and
// a page of rows that goes from one query to the next.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL_RUNS, readRuns, type RunsAnswer, type RunsNext } from "../../console/runs-list.ts";
import { parseRunListQuery } from "../../src/runs/run-list.ts";

const summary = (runId: string) => ({ runId, workflow: "wf", status: "done" });

/** A server with these runs for each `status` that a query can start with; the cursor is an index. */
function server(lists: Record<string, string[]>) {
  const asked: string[] = [];
  const read = async (query: string): Promise<RunsAnswer> => {
    asked.push(query);
    const q = Object.fromEntries(new URLSearchParams(query));
    assert.ok(!("error" in parseRunListQuery({ ...q, cursor: undefined }, 0)), `the server reads ${query}`);
    const all = lists[q["status"]!] ?? [];
    const from = Number(q["cursor"] ?? 0);
    const to = from + Number(q["limit"]);
    return { runs: all.slice(from, to).map(summary), ...(to < all.length ? { next: String(to) } : {}) };
  };
  return { asked, read };
}

test("all runs are the live ones, then the ended ones, page after page", async () => {
  const { read } = server({ live: ["l1", "l2", "l3"], ended: ["e1", "e2", "e3"] });
  const pages: string[][] = [];
  let next: RunsNext | null = { part: 0 };
  while (next) {
    const page = await readRuns(read, "wf", ALL_RUNS, 2, next);
    assert.ok(page);
    pages.push(page.rows.map((r) => r.runId));
    next = page.next;
  }
  assert.deepEqual(pages, [
    ["l1", "l2"],
    ["l3", "e1"],
    ["e2", "e3"],
  ]);
});

test("the time is for the ended runs only, and the text that the person looks for is for each", async () => {
  const { read, asked } = server({});
  await readRuns(read, "plan/weekly", { show: "incidents", since: "7d", find: "a b" }, 50);
  assert.deepEqual(asked, [
    "status=live&has=incidents&workflow=plan%2Fweekly&limit=50&find=a%20b",
    "status=ended&has=incidents&workflow=plan%2Fweekly&limit=50&find=a%20b&since=7d",
  ]);
  asked.length = 0;
  await readRuns(read, null, { show: "failed", since: null, find: "" }, 50);
  assert.deepEqual(asked, ["status=failed,error&limit=50"], "no Workflow: the runs of each");
  asked.length = 0;
  await readRuns(read, "wf", { show: "waiting", since: "7d", find: "" }, 50);
  await readRuns(read, "wf", { show: "failed", since: "30d", find: "" }, 50);
  assert.deepEqual(asked, [
    "status=live&has=gates&workflow=wf&limit=50",
    "status=failed,error&workflow=wf&limit=50&since=30d",
  ]);
});

test("a read that fails gives no page: a part of the rows would say that the others do not exist", async () => {
  const { read } = server({ live: ["l1"] });
  const broken = async (query: string) => (query.startsWith("status=ended") ? null : read(query));
  assert.equal(await readRuns(broken, "wf", ALL_RUNS, 50), null);
});
