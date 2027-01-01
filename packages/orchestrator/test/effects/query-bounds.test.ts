// The two bounds of an Instance on its query pods (ADR-0090).

import { test } from "node:test";
import assert from "node:assert/strict";
import { queryBounds } from "../../src/effects/query-bounds.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a Query above the bound on the count waits, in the order of the asks, and hears why one time", async () => {
  const bounds = queryBounds(() => ({ maxQueryPods: 2, queryPodStartsPerSecond: 100 }));
  const order: string[] = [];
  const waits: string[] = [];
  const signal = new AbortController().signal;
  const take = async (name: string) => {
    const free = await bounds.take({ signal, waits: (r) => void waits.push(`${name}: ${r}`) });
    order.push(name);
    return free;
  };
  const a = await take("a");
  const held = bounds.hold();
  const b = take("b");
  const c = take("c");
  await tick();
  assert.deepEqual(order, ["a"]);
  a();
  a();
  await b;
  await tick();
  assert.deepEqual(order, ["a", "b"], "a place that is freed two times is one place");
  held();
  await c;
  const reason = "2 query pods of the Instance exist, and its bound is 2 (functions.maxQueryPods)";
  assert.deepEqual(waits, [`b: ${reason}`, `c: ${reason}`]);
});

test("a Query whose state exits leaves the queue, and holds up no other one", async () => {
  const bounds = queryBounds(() => ({ maxQueryPods: 1, queryPodStartsPerSecond: 100 }));
  const waits = (): void => {};
  const free = await bounds.take({ signal: new AbortController().signal, waits });
  const exit = new AbortController();
  const gone = bounds.take({ signal: exit.signal, waits });
  const next = bounds.take({ signal: new AbortController().signal, waits });
  exit.abort(new Error("the state exited"));
  await assert.rejects(gone, /the state exited/);
  free();
  await next;
});

test("the starts of one second are bounded, and the next one starts when the second passed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const bounds = queryBounds(
    () => ({ maxQueryPods: 100, queryPodStartsPerSecond: 2 }),
    () => now,
  );
  let started = 0;
  const waits: string[] = [];
  for (let n = 0; n < 5; n++) {
    void bounds.take({ signal: new AbortController().signal, waits: (r) => void waits.push(r) }).then(() => started++);
  }
  for (const [at, count] of [
    [0, 2],
    [999, 2],
    [1000, 4],
    [2000, 5],
  ] as const) {
    const ms = at - now;
    now = at;
    t.mock.timers.tick(ms);
    await tick();
    assert.equal(started, count, `at ${at} ms`);
  }
  assert.match(waits[0]!, /functions\.queryPodStartsPerSecond/);
});
