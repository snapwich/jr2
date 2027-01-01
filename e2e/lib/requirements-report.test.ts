// The reader of the report, on the report that the CLI's own code writes, without a cluster: a change of the text there
// that this reader misses fails here, not in a @kind scenario.

import assert from "node:assert/strict";
import { test } from "node:test";
import { reportIn, reportLinesIn } from "./requirements-report.ts";

// By its url: the module is of another package, which this one typechecks without.
const source = new URL("../../packages/cli/src/converge/requirements.ts", import.meta.url).href;
const { reportLines } = (await import(source)) as { reportLines: (opts: unknown) => string[] };

const at = "2026-12-27T00:46:31.133Z";
const good = {
  node: "a",
  runtimeClass: "kata-jr2",
  proofs: new Map([
    ["fence", { level: "full", at }],
    ["kernel", { level: "own", at }],
    ["limits", { level: "full", at }],
    ["privilege", { level: "full", at }],
    ["work", { level: "full", at }],
    ["docker", { level: "full", at }],
  ]),
  faults: new Map(),
};
const bad = {
  node: "b",
  runtimeClass: "kata-jr2",
  proofs: new Map(),
  faults: new Map(
    (["fence", "kernel", "limits", "work"] as const).map((r) => [r, { cause: "unread", why: "no pod: x" }]),
  ),
};
const opts = {
  record: { runtimeClasses: ["kata-jr2"], accepted: { "node-reach": { level: "open", date: "2026-12-26" } } },
  states: [good, bad],
  what: "Sandbox node",
  docker: ["dockered"],
  also: [{ name: "operator", state: "proven" }],
};
const lines = reportLines(opts);

test("each row and each node that is left out is read from the CLI's own report (ADR-0089)", () => {
  const [part, ...rest] = reportIn(["images: built", ...lines, "sandbox nodes: a", ""].join("\n"));
  assert.equal(rest.length, 0);
  assert.equal(part!.runtimeClass, "RuntimeClass kata-jr2");
  assert.equal(part!.nodes, 2);
  assert.deepEqual(
    [...part!.rows],
    [
      ["fence", { state: "proven", text: "1 of 2 nodes" }],
      ["kernel", { state: "proven", text: "1 of 2 nodes" }],
      ["node reach", { state: "lowered", text: "open, accepted by the cluster's record of 2026-12-26" }],
      ["limits", { state: "proven", text: "1 of 2 nodes" }],
      ["privilege", { state: "proven", text: '1 of 2 nodes (needed by workflow "dockered")' }],
      ["work", { state: "proven", text: "1 of 2 nodes" }],
      ["docker", { state: "proven", text: '1 of 2 nodes (needed by workflow "dockered")' }],
      ["operator", { state: "proven", text: "" }],
    ],
  );
  assert.deepEqual(part!.leftOut, [{ node: "b", why: "fence, kernel, limits, work: no pod: x" }]);
});

test("the report of jr2 cluster prove is read too, one part for each RuntimeClass", () => {
  const other = { ...good, runtimeClass: "e2e-runc", proofs: new Map(), faults: new Map(bad.faults) };
  const parts = reportIn(reportLines({ ...opts, states: [good, other], what: "node", docker: "tried" }).join("\n"));
  assert.deepEqual(
    parts.map((p) => [p.runtimeClass, p.nodes, p.rows.get("kernel")?.state]),
    [
      ["RuntimeClass kata-jr2", 1, "proven"],
      ["RuntimeClass e2e-runc", 1, "not proven"],
    ],
  );
});

test("the lines of the report end at the first line that is not of it", () => {
  assert.deepEqual(reportLinesIn(["before", ...lines, "sandbox nodes: a", "  x"].join("\n")), lines);
  assert.deepEqual(reportLinesIn("jr2 up\n  requirements: none\n"), []);
});

test("a node whose `work` is `group` is read with what it takes (ADR-0005)", () => {
  const group = {
    ...good,
    proofs: new Map([...good.proofs, ["node-reach", { level: "isolated", at }], ["work", { level: "group", at }]]),
    less: new Map([["work", "no default ACL: x"]]),
  };
  const [part] = reportIn(reportLines({ ...opts, states: [group], what: "node", docker: [], noAcl: true }).join("\n"));
  assert.deepEqual(part!.rows.get("work"), { state: "proven", text: "1 of 1 node (group on 1)" });
  assert.deepEqual(part!.leftOut, []);
  assert.deepEqual(part!.onlyFor, [
    { what: "a Workspace with no Repo Slot", node: "a", why: "work: no default ACL: x" },
  ]);
});

test("the row of the query pod and each node that is left out for it are read (ADR-0089)", () => {
  const on = { runtimeClass: "query_pod" };
  const states = [
    { ...on, node: "a", proofs: new Map([["query", { level: "full", at }]]), faults: new Map() },
    { ...on, node: "b", proofs: new Map(), faults: new Map([["query", { cause: "broken", why: "it reached x" }]]) },
  ];
  const [part] = reportIn(reportLines({ ...opts, query: { states, workflows: ["ask"] } }).join("\n"));
  assert.deepEqual(part!.rows.get("query pod"), { state: "proven", text: '1 of 2 nodes (needed by workflow "ask")' });
  assert.deepEqual(part!.leftOutForQuery, [{ node: "b", why: "query pod: it reached x" }]);
  assert.deepEqual(part!.leftOut.length, 1);
});
