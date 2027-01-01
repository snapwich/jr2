// The bound on the Scripts that run at one time in the script pod of a Workspace (ADR-0060, ADR-0090).

import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_SCRIPTS_AT_ONCE } from "../../src/effects/function-wire.ts";
import { scriptBounds } from "../../src/effects/script-bounds.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const { signal } = new AbortController();
const waits = (): void => {};

test("a Script above the bound of its Workspace waits, in the order of the asks, and hears why one time; another Workspace does not wait", async () => {
  const bounds = scriptBounds();
  const places = await Promise.all(
    Array.from({ length: MAX_SCRIPTS_AT_ONCE }, () => bounds.take("w1", { signal, waits })),
  );
  const order: string[] = [];
  const told: string[] = [];
  const next = (name: string) =>
    bounds.take("w1", { signal, waits: (r) => void told.push(r) }).then((free) => (order.push(name), free));
  const [a, b] = [next("a"), next("b")];
  await bounds.take("w2", { signal, waits });
  await tick();
  assert.deepEqual(order, []);
  const reason = "4 Scripts of the Workspace run in its script pod, and the bound is 4";
  assert.deepEqual(told, [reason, reason]);
  places[0]!();
  places[0]!();
  await a;
  await tick();
  assert.deepEqual(order, ["a"], "a place that is freed two times is one place");
  places[1]!();
  await b;
});

test("a Script that went on through a restart is counted and never waits, and one whose state exits leaves the queue", async () => {
  const bounds = scriptBounds();
  const held = Array.from({ length: MAX_SCRIPTS_AT_ONCE + 1 }, () => bounds.hold("w1"));
  const exit = new AbortController();
  const gone = bounds.take("w1", { signal: exit.signal, waits });
  const next = bounds.take("w1", { signal, waits });
  exit.abort(new Error("the state exited"));
  await assert.rejects(gone, /the state exited/);
  held[0]!();
  let placed = false;
  void next.then(() => (placed = true));
  await tick();
  assert.equal(placed, false, "4 run");
  held[1]!();
  await next;
});
