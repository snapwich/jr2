// The Requirements as jr2 judges and reports them (ADR-0089): the nodes that can serve a Sandbox, the report, and the
// lower Levels that would cover a failure.

import assert from "node:assert/strict";
import { test } from "node:test";
import { noClusterRecord, type ClusterRecord } from "../src/converge/cluster-record.ts";
import { needsOf } from "../src/converge/proofs.ts";
import {
  landingOf,
  afterAccept,
  groupOnlyNodes,
  lowerLevelOffers,
  nodeStates,
  reportLines,
  unservedNodes,
  type TrialResult,
  type Verdict,
} from "../src/converge/requirements.ts";

const AT = "2026-12-26T10:00:00.000Z";
const FULL = {
  fence: { level: "full" },
  kernel: { level: "own" },
  "node-reach": { level: "isolated" },
  limits: { level: "full" },
  work: { level: "full" },
} as const satisfies Record<string, Verdict>;
const broken = (why: string): Verdict => ({ cause: "broken", why });
const results = (node: string, over: Partial<Record<keyof typeof FULL, Verdict>> = {}, runtimeClass = "rc") =>
  Object.entries({ ...FULL, ...over }).map(
    ([requirement, v]) => ({ node, runtimeClass, requirement, ...v }) as TrialResult,
  );
const record = (accepted: ClusterRecord["accepted"] = {}, runtimeClasses = ["rc"]): ClusterRecord => ({
  runtimeClasses,
  accepted,
});
const report = (r: ClusterRecord, ...of: TrialResult[][]) =>
  reportLines({ record: r, states: nodeStates(of.flat(), AT), what: "Sandbox node" });

test("the report: one line for each Requirement, in the form of ADR-0089", () => {
  const r = record({ "node-reach": { level: "no-listeners", date: "2026-12-20" } });
  const lower = { "node-reach": { level: "no-listeners" } } as const;
  assert.deepEqual(report(r, results("a", lower), results("b", lower)), [
    "requirements: 2 Sandbox nodes, RuntimeClass rc",
    "  fence       proven       2 of 2 nodes",
    "  kernel      proven       2 of 2 nodes",
    "  node reach  lowered      no-listeners, accepted by the cluster's record of 2026-12-20, 2 of 2 nodes",
    "  limits      proven       2 of 2 nodes",
    "  work        proven       2 of 2 nodes",
  ]);
});

test("the report: a Level that states nothing proven is lowered, and a node that proves the full Level is proven", () => {
  const open = record({
    kernel: { level: "node", date: "2026-12-20" },
    "node-reach": { level: "open", date: "2026-12-21" },
  });
  const lines = report(open, results("a", { kernel: broken("x"), "node-reach": broken("y") }));
  assert.ok(lines.includes("  kernel      lowered      node, accepted by the cluster's record of 2026-12-20"));
  assert.ok(lines.includes("  node reach  lowered      open, accepted by the cluster's record of 2026-12-21"));
  assert.ok(!lines.some((l) => l.includes("left out")));
  const accepted = record({ "node-reach": { level: "no-listeners", date: "2026-12-20" } });
  assert.ok(report(accepted, results("a")).includes("  node reach  proven       1 of 1 node"));
});

test("the report names each node that is left out, with why, and one cause of all Trials one time", () => {
  const dead = Object.fromEntries(
    Object.keys(FULL).map((r) => [r, { cause: "unread", why: "the pod did not start" }]),
  ) as Record<keyof typeof FULL, Verdict>;
  const absent = Object.fromEntries(
    Object.keys(FULL).map((r) => [r, { cause: "absent", why: "the node lacks the label x" }]),
  ) as Record<keyof typeof FULL, Verdict>;
  const lines = report(
    record(),
    results("a"),
    results("b", { fence: broken("reached 1.1.1.1"), "node-reach": { level: "no-listeners" } }),
    results("c", dead),
    results("d", absent),
  );
  assert.equal(lines[0], "requirements: 3 Sandbox nodes, RuntimeClass rc", "d was not tried");
  assert.deepEqual(
    lines.filter((l) => l.includes("left out")),
    [
      "  left out: b: fence: reached 1.1.1.1",
      "  left out: b: node reach: the Trial proved the Level no-listeners, and the cluster's record does not accept it",
      "  left out: c: fence, kernel, node reach, limits, work: the pod did not start",
      "  left out: d: the node lacks the label x",
    ],
  );
  assert.ok(lines.includes("  fence       proven       1 of 3 nodes"));
});

test("a node serves a Sandbox when one RuntimeClass meets each need there; an untried node does not count", () => {
  const needs = needsOf(record());
  const states = nodeStates(
    [
      ...results("a", { kernel: broken("x") }, "one"),
      ...results("a", {}, "two"),
      // Each class misses another Requirement: no class serves b.
      ...results("b", { kernel: broken("x") }, "one"),
      ...results("b", { fence: broken("x") }, "two"),
      ...results("c", { fence: { cause: "absent", why: "x" } }, "one"),
      // The node read gave no result, so no Trial ran.
      ...results("d", { fence: { cause: "untried", why: "x" } }, "one"),
    ],
    AT,
  );
  assert.deepEqual(unservedNodes(states, needs), ["b"]);
});

test("the lower Levels that would cover a failure: the highest one that covers each node, and none for another Requirement", () => {
  const offers = (r: ClusterRecord, ...of: TrialResult[][]) =>
    lowerLevelOffers(nodeStates(of.flat(), AT), r).map((o) => [o.requirement, o.level, o.nodes]);
  const noListeners = { "node-reach": { level: "no-listeners" } } as const;
  const reached = { "node-reach": broken("reached") };
  assert.deepEqual(offers(record(), results("a")), []);
  assert.deepEqual(offers(record(), results("a", noListeners)), [["node-reach", "no-listeners", ["a"]]]);
  assert.deepEqual(offers(record(), results("a", noListeners), results("b", reached)), [
    ["node-reach", "open", ["a", "b"]],
  ]);
  assert.deepEqual(offers(record(), results("a", { ...reached, kernel: broken("same") })), [
    ["kernel", "node", ["a"]],
    ["node-reach", "open", ["a"]],
  ]);
  assert.deepEqual(offers(record(), results("a", { fence: broken("x"), limits: broken("x") })), []);
  // A lower Level that leaves the node with no Sandbox gains nothing, so it is not offered.
  const dead = Object.fromEntries(
    Object.keys(FULL).map((r) => [r, { cause: "unread", why: "ErrImagePull" }]),
  ) as Record<keyof typeof FULL, Verdict>;
  assert.deepEqual(offers(record(), results("a", dead)), [], "a pod that did not start");
  assert.deepEqual(offers(record(), results("a", { ...reached, fence: broken("x") })), []);
  assert.deepEqual(offers(record(), results("a", { ...reached, fence: broken("x") }), results("b", reached)), [
    ["node-reach", "open", ["b"]],
  ]);
  // Two RuntimeClasses: only the one that lower Levels alone can cover counts.
  assert.deepEqual(
    offers(
      record({}, ["one", "two"]),
      results("a", { kernel: broken("x"), limits: broken("x") }, "one"),
      results("a", reached, "two"),
    ),
    [["node-reach", "open", ["a"]]],
  );
  // An accepted Level that does not cover the node is offered lower.
  const has = record({ "node-reach": { level: "no-listeners", date: "2026-12-20" } });
  assert.deepEqual(offers(has, results("a", reached)), [["node-reach", "open", ["a"]]]);
});

test("a node that is left out has the names of its Node classes (ADR-0084, ADR-0052)", () => {
  const states = nodeStates([...results("a"), ...results("big", { limits: broken("x") })], AT);
  const lines = reportLines({
    record: record(),
    states,
    what: "Sandbox node",
    nodeClasses: (n) => (n === "big" ? ["highmem"] : []),
  });
  assert.ok(lines.includes('  left out: big (Node class "highmem"): limits: x'), lines.join("\n"));
});

test("a cluster with no record names no RuntimeClass", () => {
  const lines = report(noClusterRecord(), results("a", {}, "no_runtime_class"));
  assert.equal(lines[0], "requirements: 1 Sandbox node, no RuntimeClass");
});

test("a Sandbox lands on the first RuntimeClass of the record with a node that meets its needs, among the nodes of its selection", () => {
  const r = record({}, ["one", "two"]);
  const states = nodeStates(
    [
      results("a", { limits: broken("x") }, "one"),
      results("b", {}, "one"),
      results("a", {}, "two"),
      results("c", { kernel: { cause: "absent", why: "no label" } }, "two"),
    ].flat(),
    AT,
  );
  const land = (nodes: string[], docker = false) =>
    landingOf(states, { record: r, needs: needsOf(r, { docker }), docker, nodes });
  assert.deepEqual(land(["a", "b", "c"]), { runtimeClass: "one", nodes: ["b"] });
  assert.deepEqual(land(["a", "c"]), { runtimeClass: "two", nodes: ["a"] });
  assert.equal(land(["c"]), undefined);
  assert.equal(land([]), undefined);
  assert.equal(land(["a", "b"], true), undefined, "no Proof of privilege");
  // A pod with no RuntimeClass never has Docker access, whatever its Proofs.
  const none = record({}, []);
  const all = nodeStates(
    [
      ...results("a", {}, "no_runtime_class"),
      { node: "a", runtimeClass: "no_runtime_class", requirement: "privilege", level: "full" } as TrialResult,
      { node: "a", runtimeClass: "no_runtime_class", requirement: "docker", level: "full" } as TrialResult,
    ],
    AT,
  );
  const at = { record: none, needs: needsOf(none, { docker: true }), nodes: ["a"] };
  assert.equal(landingOf(all, { ...at, docker: true }), undefined);
  assert.deepEqual(landingOf(all, { ...at, docker: false }), { runtimeClass: "no_runtime_class", nodes: ["a"] });
});

test("the report names the Workflows that need privilege, and a node that is left out only for Docker access", () => {
  const of = (requirement: string) => (node: string, v: Verdict) =>
    ({ node, runtimeClass: "rc", requirement, ...v }) as TrialResult;
  const [privilege, docker] = [of("privilege"), of("docker")];
  const states = nodeStates(
    [
      ...results("a"),
      privilege("a", { level: "full" }),
      docker("a", { level: "full" }),
      docker("b", { level: "full" }),
      ...results("b"),
      privilege("b", broken("the cluster refuses it")),
    ],
    AT,
  );
  const lines = reportLines({ record: record(), states, what: "Sandbox node", docker: ["build"] });
  assert.ok(lines.includes('  privilege   proven       1 of 2 nodes (needed by workflow "build")'), lines.join("\n"));
  assert.ok(lines.includes('  docker      proven       2 of 2 nodes (needed by workflow "build")'), lines.join("\n"));
  assert.ok(lines.includes("  left out for Docker access: b: privilege: the cluster refuses it"), lines.join("\n"));
});

test("a node that is left out also has the cause that is of Docker access alone, and no cause two times", () => {
  const leftOut = (over: Record<string, Verdict>) =>
    reportLines({ record: record(), states: nodeStates(results("a", over), AT), what: "node", docker: "tried" }).filter(
      (l) => l.includes("left out"),
    );
  assert.deepEqual(
    leftOut({ work: broken("no ACL"), privilege: { level: "full" }, docker: broken("no packet filter") }),
    ["  left out: a: work: no ACL", "  left out for Docker access: a: docker: no packet filter"],
  );
  const same = broken("the pod did not start");
  const each = Object.fromEntries([...Object.keys(FULL), "privilege", "docker"].map((k) => [k, same]));
  assert.equal(leftOut(each).length, 1, "one cause of each Trial");
});

test("a node that is left out for a fact of the Instance's Sizes keeps its Proofs, and no Sandbox lands there", () => {
  const [a, b] = nodeStates([...results("a"), ...results("b")], AT);
  const states = [{ ...a!, left: "/dev/shm is too small" }, b!];
  const lines = reportLines({ record: record(), states, what: "Sandbox node" });
  assert.ok(lines.includes("  left out: a: /dev/shm is too small"), lines.join("\n"));
  assert.ok(lines.includes("  fence       proven       2 of 2 nodes"));
  const at = { record: record(), needs: needsOf(record()), docker: false };
  assert.deepEqual(landingOf(states, { ...at, nodes: ["a", "b"] })?.nodes, ["b"]);
  assert.equal(landingOf(states, { ...at, nodes: ["a"] }), undefined);
  assert.deepEqual(lowerLevelOffers([states[0]!], record()), []);
});

const GROUP = { work: { level: "group", less: "an emptyDir takes no default ACL" } } as const;

test("the report: a node with `work` at `group` is not left out where some Workspace needs no default ACL, and a line says what it takes", () => {
  const states = nodeStates([...results("a"), ...results("g", GROUP)], AT);
  const lines = reportLines({ record: record(), states, what: "node", noAcl: true });
  assert.ok(lines.includes("  work        proven       2 of 2 nodes (group on 1)"), lines.join("\n"));
  assert.deepEqual(
    lines.filter((l) => /^ {2}(left out|only for)/.test(l)),
    ["  only for a Workspace with no Repo Slot: g: work: an emptyDir takes no default ACL"],
  );
  // Each node with `work` at `full`, or no Workspace that `group` serves: the report is as it was.
  const all = reportLines({ record: record(), states: nodeStates(results("a"), AT), what: "node", noAcl: true });
  assert.ok(all.includes("  work        proven       1 of 1 node"), all.join("\n"));
  const strict = reportLines({ record: record(), states, what: "node" });
  assert.ok(strict.includes("  work        proven       1 of 2 nodes"), strict.join("\n"));
  assert.ok(strict.includes("  left out: g: work: an emptyDir takes no default ACL"));
});

test("a node with another fault and `work` at `group` is left out, and gives an offer only for a Workspace that needs no default ACL", () => {
  const open = nodeStates(results("g", { ...GROUP, "node-reach": broken("reached") }), AT);
  const lines = reportLines({ record: record(), states: open, what: "node", noAcl: true });
  assert.deepEqual(
    lines.filter((l) => /^ {2}(left out|only for)/.test(l)),
    [
      "  left out: g: node reach: reached",
      "  only for a Workspace with no Repo Slot: g: work: an emptyDir takes no default ACL",
    ],
  );
  const offered = (kind: { noAcl?: boolean }) => lowerLevelOffers(open, record(), kind).map((o) => o.requirement);
  assert.deepEqual(offered({ noAcl: true }), ["node-reach"]);
  assert.deepEqual(offered({}), [], "a lower Level gives such a Workspace no node");
  const [offer] = lowerLevelOffers(open, record(), { noAcl: true });
  assert.deepEqual(offer!.groupOnly, ["g"], "what the node serves after the accept");
  assert.match(afterAccept(offer!), /After it, g serves only a Workspace with no Repo Slot/);
  // On another RuntimeClass the same Level gives the node each Workspace.
  const two = nodeStates(
    [
      ...results("g", { ...GROUP, "node-reach": broken("reached") }, "one"),
      ...results("g", { "node-reach": broken("reached") }, "two"),
    ],
    AT,
  );
  const [both] = lowerLevelOffers(two, record({}, ["one", "two"]), { noAcl: true });
  assert.deepEqual([both!.groupOnly, afterAccept(both!)], [[], ""]);
});

test("a node serves only a Workspace that needs no default ACL when no RuntimeClass there proves `work` at `full`", () => {
  const states = nodeStates(
    [
      ...results("a", GROUP, "one"),
      ...results("a", {}, "two"),
      ...results("g", GROUP, "one"),
      ...results("bad", { ...GROUP, fence: broken("x") }, "one"),
    ],
    AT,
  );
  assert.deepEqual(groupOnlyNodes(states, record({}, ["one", "two"])), ["g"]);
});
