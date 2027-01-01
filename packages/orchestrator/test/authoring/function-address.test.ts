// The address of a function (ADR-0090): the walk of the Orchestrator to each Script and Query of a Machine, the walk of the
// pod along one address, and what `jr2 check` says of a function that has none.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createMachine, fromPromise, setup, spawnChild, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { addressFaults, addressText, addressesOf, functionAt } from "../../src/authoring/function-address.ts";
import { pool, source } from "../../src/authoring/pool.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { chartActors } from "../../src/chart/compile.ts";
import { functionOf } from "../../src/effects/function-effect.ts";
import {
  ToFunctionShape,
  encodeFrame,
  orchestratorFrames,
  type FunctionAddress,
} from "../../src/effects/function-wire.ts";
import { http } from "../../src/effects/http-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { script } from "../../src/effects/script-effect.ts";

const FILE = "workflows/triage.ts";
const workflow = (as: string) =>
  import(`../fixtures/functions/workflows/triage.ts?${as}`) as Promise<Record<string, unknown>>;

const Name = z.object({ name: z.string() });
const uses = { runs: http({ method: "GET", url: "https://example.com", idempotent: true }) };
const ci = () => query(async () => ({ name: "ci" }), { output: Name, uses });
const verify = () => script(async () => ({ name: "verify" }), { output: Name });
const machineWith = (actors: Record<string, unknown>, config: object = {}): AnyStateMachine =>
  setup({ actors: actors as never }).createMachine({ id: "m", ...config } as never) as unknown as AnyStateMachine;

/** The name that a function gives: which one it is. */
const nameOf = async (definition: { fn: (...args: never[]) => Promise<unknown> }) =>
  ((await definition.fn()) as { name: string }).name;

test("each place of a Machine that can hold a Script or a Query gives it an address", async () => {
  const { machine } = await workflow("orchestrator");
  const found = addressesOf(machine as AnyStateMachine, FILE);
  const names = await Promise.all(found.map(({ definition }) => nameOf(definition)));
  const paths = found.map(({ address }, i) => [names[i], definitionKind(found[i]!), JSON.stringify(address.path)]);
  const below = (...steps: unknown[]) => JSON.stringify(["worker", { actor: "body" }, ...steps]);
  assert.deepEqual(paths, [
    ["source", "query", '["source"]'],
    ["verify", "script", below({ actor: "verify" })],
    ["verify", "script", below({ actor: "again" })],
    ["pinned", "script", below({ actor: "pinned" })],
    ["look", "query", below({ actor: "ci" }, "look")],
    ["status", "query", below({ effect: "status" })],
    ["ownOnly", "query", below({ actor: "ownOnly" })],
    ["read", "query", below({ actor: "read" })],
    // The Machine at two slots is walked one time.
    ["deep", "query", below({ actor: "one" }, { actor: "deep" })],
  ]);
  assert.deepEqual(addressFaults(machine as AnyStateMachine, FILE), []);
});
const definitionKind = (one: { definition: { kind: string } }) => one.definition.kind;

test("the pod, which imports the file itself, finds the same function at each address that came over the wire", async () => {
  const orchestrator = await workflow("orchestrator");
  const pod = await workflow("pod");
  assert.notEqual(orchestrator.machine, pod.machine);
  const found = addressesOf(orchestrator.machine as AnyStateMachine, FILE);
  assert.deepEqual(
    addressesOf(pod.machine as AnyStateMachine, FILE).map(({ address }) => address),
    found.map(({ address }) => address),
  );
  for (const { address, definition } of found) {
    const { frames } = orchestratorFrames().push(
      encodeFrame({ frame: "start", function: "f", kind: definition.kind, address, assembly: "0123456789ab" }),
    );
    const head = ToFunctionShape.parse(frames[0]!.head);
    assert.ok(head.frame === "start");
    const there = functionAt(pod, head.address);
    assert.ok("definition" in there, addressText(address));
    assert.equal(there.definition.kind, definition.kind);
    assert.notEqual(there.definition, definition);
    assert.equal(await nameOf(there.definition), await nameOf(definition));
    // And back: the address that the walk of the pod gives for that definition is this one.
    const back = addressesOf(pod.machine as AnyStateMachine, FILE).filter((f) => f.definition === there.definition);
    assert.ok(back.some((f) => JSON.stringify(f.address) === JSON.stringify(address)));
  }
});

test("a lent slot has the address of `lends.effects`, and the key of `actors` leads to it too", async () => {
  const exports = await workflow("orchestrator");
  const at = (step: FunctionAddress["path"][number]) =>
    functionAt(exports, { file: FILE, path: ["worker", { actor: "body" }, step] });
  const lent = at({ effect: "status" });
  assert.ok("definition" in lent);
  assert.deepEqual(at({ actor: "status" }), lent);
  // A slot that is not lent has no address of a lent one, and a lent `command` is no function.
  assert.ok("fault" in at({ effect: "ownOnly" }));
  assert.ok("fault" in at({ effect: "tests" }));
});

test("the copy of a lent Effect that a Chart invokes has the definition of the slot", () => {
  const logic = verify();
  const checked = chartActors({ verify: logic as never }).verify;
  assert.notEqual(checked, logic);
  assert.equal(functionOf(checked), functionOf(logic));
  assert.ok(functionOf(logic) !== undefined);
});

test("an address that leads to no function gives a fault, and never another function", async () => {
  const exports = await workflow("orchestrator");
  const fault = (path: FunctionAddress["path"], from: unknown = exports) => {
    const at = functionAt(from, { file: FILE, path });
    assert.ok("fault" in at, JSON.stringify(path));
    return at.fault;
  };
  assert.match(fault(["source"], {}), /exports no Machine as `machine`/);
  assert.match(fault(["source"], null), /exports no Machine/);
  assert.match(fault(["look"]), /no slot of machine "triage"/);
  assert.match(fault([{ actor: "worker" }]), /no slot/);
  assert.match(fault([{ actor: "read" }]), /no slot/);
  assert.match(fault(["worker"]), /leads to no Script and no Query/);
  assert.match(fault(["source", "look"]), /leads to no Script and no Query/);
  const body: FunctionAddress["path"] = ["worker", { actor: "body" }];
  assert.match(fault([...body, { actor: "ci" }]), /no slot/);
  assert.match(fault([...body, { actor: "tests" }]), /leads to no Script and no Query/);
  assert.match(fault([...body, { actor: "constructor" }]), /no slot of machine "body" is at constructor/);
  assert.match(fault([...body, "worker"]), /no slot/);
});

test("a Machine that composes itself is walked one time", async () => {
  const { recursive } = await workflow("orchestrator");
  const found = addressesOf(recursive as AnyStateMachine, FILE);
  assert.deepEqual(
    found.map(({ address }) => address.path),
    [[{ actor: "own" }]],
  );
  // A longer path to the same slot is good for the pod.
  const at = functionAt({ machine: recursive }, { file: FILE, path: [{ actor: "self" }, { actor: "own" }] });
  assert.ok("definition" in at);
});

test("the shortest path to a Machine is its address, whatever the order of the slots", () => {
  const inner = machineWith({ ci: ci() });
  const machine = machineWith({ long: machineWith({ inner }), short: inner });
  assert.deepEqual(
    addressesOf(machine, FILE).map(({ address }) => address.path),
    [[{ actor: "short" }, { actor: "ci" }]],
  );
});

test("a function that no key leads to is a fault that says what to write", () => {
  const inline = createMachine({ id: "m", initial: "a", states: { a: { invoke: { src: ci() as never } } } });
  assert.deepEqual(addressFaults(inline as never, FILE), [
    'machine "m": state "m.a" invokes a Query with no key of actors, so the function has no address and no pod can find it ' +
      '— write actors: { <name>: query(...) }, and name it: src: "<name>" (ADR-0090)',
  ]);

  // In a Machine that is written directly in an invoke, at any depth.
  const child = machineWith({ inner: machineWith({ verify: verify() }) });
  const held = createMachine({ id: "m", initial: "a", states: { a: { invoke: { src: child as never } } } });
  assert.deepEqual(addressesOf(held as never, FILE), []);
  const [fault, ...more] = addressFaults(held as never, FILE);
  assert.match(fault!, /state "m.a" invokes a Machine that has a Script with no key.*actors: \{ <name>: <machine> \}/);
  assert.deepEqual(more, []);
  // The same Machine at a key too: the function has an address.
  const both = machineWith({ child }, { invoke: { src: child } });
  assert.deepEqual(addressFaults(both, FILE), []);
  assert.equal(addressesOf(both, FILE).length, 1);

  // A spawn in the entry, in the exit and in a transition.
  const spawns = (logic: unknown) => spawnChild(logic as never);
  const spawned = machineWith(
    {},
    { entry: spawns(ci()), exit: spawns(ci()), on: { go: { actions: spawns(verify()) } } },
  );
  const lines = addressFaults(spawned, FILE);
  assert.equal(lines.length, 3);
  for (const line of lines) assert.match(line, /state "m" spawns a (Script|Query).*spawnChild\("<name>"\)/);
});

test("a Query as the `next` of a Source has no address, and a path or a file that makes no address is a fault", () => {
  const worker = machineWith({});
  const items = pool(worker, {
    source: source({ next: fromPromise(async () => null) }),
    itemId: (item: { id: string }) => item.id,
  }).provide({ actors: { next: ci() } } as never) as unknown as AnyStateMachine;
  assert.deepEqual(addressesOf(items, FILE), []);
  assert.match(addressFaults(items, FILE).join(), /the `next` of its Source is a Query.*with a Query in `read`/);

  let deep = machineWith({ ci: ci() });
  for (let i = 0; i < 64; i++) deep = machineWith({ child: deep });
  assert.deepEqual(addressesOf(deep, FILE), []);
  assert.match(addressFaults(deep, FILE).join(), /at most 64 steps/);

  const one = machineWith({ ci: ci() });
  assert.equal(addressesOf(one, "workflows/a/b.ts").length, 1);
  for (const file of ["lib/a.ts", "workflows/../a.ts", "/workflows/a.ts"]) {
    assert.deepEqual(addressesOf(one, file), []);
    assert.match(addressFaults(one, file).join(), /a workflow file is in workflows\//, file);
  }
});

test("a Machine of `jr2Setup` that has a Script and a Query loads", () => {
  const machine = jr2Setup({ actors: { ci: ci(), verify: verify() } }).createMachine({
    id: "m",
    initial: "a",
    states: { a: { invoke: { src: "ci", onDone: "b" } }, b: { invoke: { src: "verify" } } },
  });
  assert.equal(addressesOf(machine as never, FILE).length, 2);
});
