// `jr2 cluster accept` (ADR-0089): what the cluster's admin can accept, the question, and the record.

import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptedLevelOf, clusterAccept } from "../src/cluster-accept.ts";
import { cluster } from "../src/commands/cluster.ts";
import type { Io } from "../src/output.ts";
import { asKube, FakeKata } from "./_kata.ts";

/** The command as the bin runs it. With no `confirm`, there is no person: the tests have no terminal. */
async function accept(k: FakeKata, args: string[], confirm?: Io["confirm"]) {
  let err = "";
  const io: Io = {
    stdout: () => {},
    stderr: (s) => void (err += s),
    env: {},
    cwd: "/",
    kubeAdmin: asKube(k),
    ...(confirm ? { confirm } : {}),
  };
  const code = await cluster(["accept", ...args], io);
  return { code, err };
}

test("it writes the Level with the day of today in UTC, and keeps what the record has", async () => {
  const k = new FakeKata(["a"]);
  k.clusterRecord = { version: "1", runtimeClasses: "kata-jr2", "accepted.kernel": "node 2026-01-02" };
  const lines: string[] = [];
  const questions: string[] = [];
  const code = await clusterAccept(asKube(k), {
    requirement: "node-reach",
    level: "open",
    confirm: async (q) => (questions.push(q), true),
    log: (l) => lines.push(l),
    now: () => Date.parse("2026-12-26T23:30:00-05:00"),
  });
  assert.equal(code, 0);
  assert.deepEqual(k.clusterRecord, {
    version: "1",
    runtimeClasses: "kata-jr2",
    "accepted.kernel": "node 2026-01-02",
    "accepted.node-reach": "open 2026-12-27",
  });
  assert.match(questions[0]!, /for each Instance on this cluster\? With it, nothing is proven of the reach/);
});

test("a Requirement with no lower Level, one that jr2 does not know, and an unknown Level are refused, also with --yes", async () => {
  const k = new FakeKata(["a"]);
  for (const requirement of ["fence", "limits", "privilege", "query"]) {
    await assert.rejects(accept(k, [requirement, "full", "--yes"]), /has the full Level only/, requirement);
  }
  for (const [requirement, level, why] of [
    ["operator", "none", /"operator" is not a Requirement/],
    ["constructor", "x", /"constructor" is not a Requirement/],
    ["kernel", "open", /"open" is not a Level of the Requirement kernel\. The lower Levels: node\. The full Level own/],
    ["node-reach", "own", /"own" is not a Level/],
  ] as const) {
    await assert.rejects(accept(k, [requirement, level, "--yes"]), why);
  }
  assert.equal(k.clusterRecord, undefined);
  assert.deepEqual(acceptedLevelOf("kernel", "node"), { requirement: "kernel", level: "node" });
});

test("with no terminal and no --yes it accepts nothing; with --yes it does", async () => {
  const k = new FakeKata(["a"]);
  const refused = await accept(k, ["kernel", "node"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /not a tty; pass --yes/);
  assert.equal(k.clusterRecord, undefined);
  assert.equal((await accept(k, ["kernel", "node", "--yes"])).code, 0);
  assert.match(k.clusterRecord!["accepted.kernel"]!, /^node \d{4}-\d{2}-\d{2}$/);
});

test("a person's no changes nothing, and a Level that is accepted now is not asked for again", async () => {
  const k = new FakeKata(["a"]);
  assert.equal((await accept(k, ["kernel", "node"], async () => false)).code, 1);
  assert.equal(k.clusterRecord, undefined);
  k.clusterRecord = { version: "1", "accepted.kernel": "node 2026-01-02" };
  const again = await accept(k, ["kernel", "node"], async () => assert.fail("asked"));
  assert.equal(again.code, 0);
  assert.match(again.err, /accepts the Level node of kernel since 2026-01-02/);
  assert.equal(k.clusterRecord["accepted.kernel"], "node 2026-01-02");
});

test("the full Level takes the lower one back, asks nothing, and keeps the rest of the record", async () => {
  for (const [requirement, full, lower] of [
    ["kernel", "own", "node"],
    ["node-reach", "isolated", "open"],
  ] as const) {
    const k = new FakeKata(["a"]);
    const rest = { version: "1", runtimeClasses: "kata-jr2" };
    k.clusterRecord = { ...rest, [`accepted.${requirement}`]: `${lower} 2026-01-02` };
    const back = await accept(k, [requirement, full], async () => assert.fail("asked"));
    assert.equal(back.code, 0);
    assert.match(back.err, new RegExp(`no longer accepts the Level ${lower} of ${requirement}`));
    assert.deepEqual(k.clusterRecord, rest);
    const again = await accept(k, [requirement, full]);
    assert.equal(again.code, 0);
    assert.match(again.err, /accepts no lower Level of/);
  }
});

test("the wrong number of arguments is the usage", async () => {
  for (const args of [[], ["kernel"], ["kernel", "node", "x"]]) {
    const { code, err } = await accept(new FakeKata(["a"]), args);
    assert.equal(code, 2);
    assert.match(err, /usage: jr2 cluster accept <requirement> <level>/);
  }
});
