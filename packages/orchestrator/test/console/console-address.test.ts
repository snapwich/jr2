// The Console's address (console/address.ts) and the places of a run's conversations on its Machine
// (console/places.ts), ADR-0032: both pure, so a link and a badge are proved with no browser.

import { test } from "node:test";
import assert from "node:assert/strict";
import { formatAddress, parseAddress, type Address } from "../../console/address.ts";
import { boxesOf, isAtPath, placesOf, placesOfRow, talkOfPlaces } from "../../console/places.ts";
import { ALL_RUNS } from "../../console/runs-list.ts";
import { setup, spawnChild } from "xstate";
import { z } from "zod";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { serializeMachine } from "../../src/runs/machine-doc.ts";
import { slotSegment } from "../../src/turns/registration.ts";
import { agent } from "../../src/turns/agent-slot.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import type { MachineDoc, RunChild } from "../../console/machine.ts";
import type { ConversationRow } from "../../console/conversation.ts";

test("an address and its text are one another's inverse", () => {
  const cases: Array<[string, Address]> = [
    ["/", { workflow: null, runId: null, conversation: null }],
    ["/workflows/release", { workflow: "release", runId: null, conversation: null }],
    ["/workflows/plan%2Fweekly/runs/r1", { workflow: "plan/weekly", runId: "r1", conversation: null }],
    [
      "/workflows/release/runs/r1?conversation=body/reviewer/5abb6ddd",
      { workflow: "release", runId: "r1", conversation: "r1/body/reviewer/5abb6ddd" },
    ],
    [
      "/workflows/release/runs/r1?conversation=a~26b%26c/x",
      { workflow: "release", runId: "r1", conversation: "r1/a~26b&c/x" },
    ],
    ["/runs", { workflow: null, runId: null, conversation: null, runs: ALL_RUNS }],
    ["/runs?show=waiting", { workflow: null, runId: null, conversation: null, runs: { ...ALL_RUNS, show: "waiting" } }],
    ["/workflows/plan%2Fweekly/runs", { workflow: "plan/weekly", runId: null, conversation: null, runs: ALL_RUNS }],
    [
      "/workflows/release/runs?show=failed&since=7d&find=4be9",
      { workflow: "release", runId: null, conversation: null, runs: { show: "failed", since: "7d", find: "4be9" } },
    ],
  ];
  for (const [text, address] of cases) {
    assert.equal(formatAddress(address), text);
    const url = new URL(text, "http://jr2");
    assert.deepEqual(parseAddress(url.pathname, url.search), address);
  }
});

test("an address that is not correct selects what it can", () => {
  const nothing = { workflow: null, runId: null, conversation: null };
  assert.deepEqual(parseAddress("/workflows/%E0%A4%A"), nothing);
  assert.deepEqual(parseAddress("/other"), nothing);
  assert.deepEqual(parseAddress("/workflows/a/", "?conversation=x/y"), { ...nothing, workflow: "a" });
  assert.deepEqual(parseAddress("/workflows/a/runs/%E0%A4%A", "?conversation=x"), { ...nothing, workflow: "a" });
  // A filter that the page does not know is none.
  assert.deepEqual(parseAddress("/workflows/a/runs/", "?show=parked&since=2h").runs, ALL_RUNS);
  // A conversation of another run is not one of this address.
  assert.equal(formatAddress({ workflow: "a", runId: "r1", conversation: "r2/x/y" }), "/workflows/a/runs/r1");
});

const coder = agent({ model: "test/model", instructions: "code" });
const finish = defineEvent({ name: "finish", input: z.object({}) });

/** A Machine with an Agent in two states and one in a nested state. */
const body = jr2Setup({
  types: {} as { context: Record<string, never> },
  events: [finish],
  actors: { coder, qa: coder },
}).createMachine({
  on: { "agent.fault": {} },
  id: "body",
  context: {},
  initial: "coding",
  states: {
    coding: { invoke: { src: "coder", input: { prompt: "go" } }, on: { finish: "fixing" } },
    fixing: { invoke: { src: "coder", input: { prompt: "fix" } }, on: { finish: "checks" } },
    checks: {
      initial: "testing",
      states: { testing: { invoke: { src: "qa", id: "qa", input: { prompt: "test" } }, on: { finish: "#end" } } },
    },
    end: { id: "end", type: "final" },
  },
});

/** The doc as the server gives it, read as the page reads it. */
const docOf = (machine: Parameters<typeof serializeMachine>[1]): MachineDoc =>
  JSON.parse(JSON.stringify(serializeMachine("wf", machine))) as MachineDoc;

const row = (instanceId: string, more: Partial<ConversationRow> = {}): ConversationRow => ({
  agent: "coder",
  instanceId,
  open: false,
  bytes: 1,
  cut: false,
  ...more,
});

test("each state that invokes an Agent is a place, and a conversation is at each state that used it", () => {
  const places = placesOf(docOf(body), []);
  assert.deepEqual(
    places.map((p) => [p.nodeId, p.state, p.agent, p.slot]),
    [
      ["body.coding", "coding", "coder", "root/coder"],
      ["body.fixing", "fixing", "coder", "root/coder"],
      ["body.checks.testing", "testing", "qa", "root/qa"],
    ],
  );
  const states = (r: ConversationRow) => placesOfRow(places, r).map((p) => p.state);
  assert.deepEqual(states(row("1", { paths: [["0.body.coding"]] })), ["coding"]);
  assert.deepEqual(states(row("2", { paths: [["0.body.coding"], ["0.body.fixing"]] })), ["coding", "fixing"]);
  assert.deepEqual(states(row("3", { paths: [["qa"]] })), ["testing"]);
  assert.deepEqual(states(row("4", { paths: [["other", "qa"]] })), [], "another Machine's");
  // A run from before the paths: each state of its slot's Agent.
  assert.deepEqual(states(row("5", { slot: "root/coder" })), ["coding", "fixing"]);
  assert.deepEqual(states(row("6")), []);
  const talk = talkOfPlaces(places, [row("1", { paths: [["0.body.coding"]] })]);
  assert.deepEqual(
    [...talk.values()].map((t) => t.rows.length),
    [1, 0, 0],
  );
});

test("a child Machine has one box for each live instance, and one for all when none is live", () => {
  const wrapped = setup({ actors: { body } }).createMachine({
    id: "wrap",
    initial: "running",
    states: { running: { invoke: { src: "body", id: "my body" } } },
  });
  const [coding] = placesOf(docOf(wrapped), []);
  assert.equal(coding?.slot, `${slotSegment("my body")}/coder`, "the slot as the ledger spells it");
  assert.equal(placesOfRow([coding!], row("1", { slot: `${slotSegment("my body")}/coder` })).length, 1);
  assert.equal(placesOfRow([coding!], row("2", { paths: [["my body", "0.body.coding"]] })).length, 1);

  const fan = setup({ actors: { body } }).createMachine({
    id: "fan",
    entry: [spawnChild("body", { id: "F-1" }), spawnChild("body", { id: "F-2" })],
  });
  const doc = docOf(fan);
  const ended = placesOf(doc, []).filter((p) => p.state === "coding");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.slot, "*/coder");
  for (const id of ["F-1", "F-2"]) {
    assert.equal(placesOfRow(ended, row(id, { paths: [[id, "0.body.coding"]] })).length, 1, `${id} is in the one box`);
    assert.equal(placesOfRow(ended, row(id, { slot: `${id}/coder` })).length, 1);
  }
  const child = (id: string): RunChild => ({ id, src: "body", status: "active", value: "coding", children: [] });
  const live = placesOf(doc, [child("F-1"), child("F-2")]).filter((p) => p.state === "coding");
  assert.deepEqual(
    live.map((p) => p.slot),
    ["F-1/coder", "F-2/coder"],
  );
  assert.deepEqual(
    placesOfRow(live, row("1", { paths: [["F-2", "0.body.coding"]] })).map((p) => p.nodeId),
    ["F-2/body.coding"],
  );
});

test("the Machine tab's boxes have the ids of the diagram, and a list of the first copies has each state once", () => {
  const fan = setup({ actors: { body } }).createMachine({
    id: "fan",
    initial: "going",
    states: { going: { entry: [spawnChild("body", { id: "F-1" }), spawnChild("body", { id: "F-2" })] } },
  });
  const doc = docOf(fan);
  const names = (live: RunChild[]) => boxesOf(doc, live).map((b) => b.nodeId);
  const inside = (scope: string) =>
    ["body", "body.coding", "body.fixing", "body.checks", "body.checks.testing", "end"].map((id) => `${scope}/${id}`);
  assert.deepEqual(names([]), ["fan.going", ...inside("~body")]);
  const child = (id: string): RunChild => ({ id, src: "body", status: "active", value: "coding", children: [] });
  const live = [child("F-1"), child("F-2")];
  assert.deepEqual(names(live), ["fan.going", ...inside("F-1"), ...inside("F-2")]);
  const boxes = boxesOf(doc, live);
  assert.deepEqual(
    boxes.filter((b) => b.first).map((b) => [b.depth, b.state.key]),
    [
      [0, "going"],
      [1, "body"],
      [2, "coding"],
      [2, "fixing"],
      [2, "checks"],
      [3, "testing"],
      [2, "end"],
    ],
  );
  // The places of the Agents and the boxes agree, so a selected box finds its conversations.
  for (const place of placesOf(doc, live))
    assert.ok(
      boxes.some((b) => b.nodeId === place.nodeId),
      place.nodeId,
    );
});

test("a Script of the run's record is at the box of its Machine", () => {
  assert.ok(isAtPath([], ""));
  assert.ok(!isAtPath([], "body"));
  assert.ok(isAtPath(["body", "a.b"], "body/a.b"));
  assert.ok(!isAtPath(["body"], "body/a"));
  assert.ok(isAtPath(["body", null], "body/F-2"), "an ended fan-out gathers in the one box");
  assert.ok(!isAtPath(["a.c", null], "abc/F-2"), "an id is text, not a pattern");
});
