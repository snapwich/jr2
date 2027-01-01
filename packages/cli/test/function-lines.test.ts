// The lines of `jr2 up` and `jr2 check` for the Scripts and the Queries of an Instance (ADR-0090), from the data of the
// Orchestrator's own walk over real Machines.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AnyStateMachine } from "xstate";
import { z } from "zod";
import { http, jr2Setup, mcp, query, script, workspace } from "@jr2/orchestrator";
import { functionViews, type JR2Config } from "@jr2/orchestrator/internal";
import { functionLines, readyScriptPodsLine } from "../src/converge/function-lines.ts";

const output = z.string();
const config: JR2Config = {
  name: "demo",
  mcp: { tracker: { url: "https://mcp.tracker.test/mcp" } },
  functions: { readyScriptPods: { default: 1, nodeClasses: { highmem: 3 } } },
};
const bodyWith = (id: string, actors: object) =>
  jr2Setup({ actors: actors as Record<string, never> }).createMachine({
    id,
    initial: "done",
    states: { done: { type: "final" } },
  } as never);
const boxed = (body: unknown, options: object = {}) =>
  workspace(body as never, { repos: { app: "https://e.test/a.git" }, ...options } as never);
const flow = (name: string, machine: unknown) => ({ name, machine: machine as AnyStateMachine });

test("a Script in a Workspace below another Machine names that Workspace and the route to its own slot", () => {
  const verify = script(async () => "", { output, timeout: "90s" });
  const box = boxed(bodyWith("body", { verify }));
  const outer = jr2Setup({ actors: { build: box as never } }).createMachine({
    id: "outer",
    initial: "a",
    states: { a: { invoke: { src: "build" } } },
  } as never);
  const [line] = functionLines(functionViews([flow("w", outer)], config));
  assert.equal(
    line,
    '  verify (on "build"): script — 90s, in a script pod, its programs in the Sandbox of the Workspace "build"'.slice(
      2,
    ),
  );
});

test("each call with `reads: true` has a line of its own, an http POST and an MCP tool; a call that can only read has none", () => {
  const uses = {
    page: http({ method: "GET", url: "https://api.test/pages", idempotent: true }),
    find: mcp.call("tracker", "find_issue", { reads: true }),
  };
  const count = query(async () => "", { output, uses: uses as never });
  const lines = functionLines(functionViews([flow("w", bodyWith("m", { count }))], config));
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^count: query — 600s, in a query pod, GET, mcp call to .*api\.test.*, no secret$/);
  assert.match(lines[1]!, /^ {2}count\.find: mcp call tracker\/find_issue.*, reads: true, no secret — .*token/);
});

test("the pool of ready script pods has a size for each selection that a Script needs, and no line with no Script (ADR-0052)", () => {
  const notes = script(async () => "", { output });
  const own = flow("a", boxed(bodyWith("a", { notes })));
  const high = flow("b", boxed(bodyWith("b", { notes }), { nodeClass: "highmem" }));
  assert.equal(
    readyScriptPodsLine([own, high, high], config),
    'functions: ready script pods: 1 for the Instance\'s own nodes, 3 for the Node class "highmem" ' +
      "(functions.readyScriptPods, ADR-0052)",
  );
  assert.equal(readyScriptPodsLine([flow("c", bodyWith("c", {}))], config), undefined);
});
