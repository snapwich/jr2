// `retry` of a Query (ADR-0090): what it calls again after, and how long it waits.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { CallError, retry, type CallFailure, type RetryOptions } from "../../src/effects/query-effect.ts";

const failed = (failure: Partial<CallFailure>): CallError =>
  new CallError({ call: "runs", outcome: "response", reason: "it failed", ...failure });

/** Run `retry` over these failures and then a value, with a clock that jumps. It gives each wait. */
async function run(t: TestContext, failures: unknown[], options?: RetryOptions) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-30T00:00:00Z") });
  const waits: number[] = [];
  let last = Date.now();
  let calls = 0;
  let done = false;
  const all = retry(async () => {
    if (calls > 0) waits.push(Date.now() - last);
    last = Date.now();
    calls += 1;
    if (failures.length > 0) throw failures.shift();
    return "value";
  }, options).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  void all.then(() => (done = true));
  for (let i = 0; !done && i < 200_000; i++) {
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    if (!done) t.mock.timers.tick(500);
  }
  t.mock.timers.reset();
  return { ...(await all), waits, calls };
}

test("it waits 1, 2 and 4 seconds, and after the fourth try it throws the error of the call", async (t) => {
  const last = failed({ status: 504 });
  const got = await run(t, [failed({ status: 429 }), failed({ status: 502 }), failed({ status: 503 }), last]);
  assert.deepEqual(got, { error: last, waits: [1000, 2000, 4000], calls: 4 });
});

test("it calls again after `unreachable` and `unknown`, and after no other failure", async (t) => {
  assert.equal((await run(t, [failed({ outcome: "unreachable" }), failed({ outcome: "unknown" })])).calls, 3);
  for (const failure of [
    failed({ status: 500 }),
    failed({ status: 404 }),
    failed({ outcome: "invalid", status: 200 }),
    failed({ outcome: "refused" }),
    new Error("an error of the function"),
  ]) {
    assert.deepEqual(await run(t, [failure]), { error: failure, waits: [], calls: 1 });
  }
});

test("a `retry-after` gives the wait, as seconds or as a date, and at most 60 seconds", async (t) => {
  const after = (value: string) => failed({ status: 429, headers: { "retry-after": value } });
  assert.deepEqual((await run(t, [after("7")])).waits, [7000]);
  assert.deepEqual((await run(t, [after("3600")])).waits, [60_000]);
  assert.deepEqual((await run(t, [after("Wed, 30 Dec 2026 00:00:20 GMT")])).waits, [20_000]);
  assert.deepEqual((await run(t, [after("soon")])).waits, [1000]);
  assert.deepEqual((await run(t, [after("1.5")])).waits, [1000]);
});

test("`tries` and `on` change it, and a wrong option is refused", async (t) => {
  assert.equal((await run(t, [failed({ status: 500 }), failed({ status: 500 })], { tries: 2, on: [500] })).calls, 2);
  assert.equal((await run(t, [failed({ status: 503 })], { on: [500] })).calls, 1);
  await assert.rejects(
    retry(async () => 1, { tries: 0 }),
    /`tries` is a whole number above 0/,
  );
  await assert.rejects(
    retry(async () => 1, { on: ["503"] as never }),
    /`on` is a list of statuses/,
  );
  await assert.rejects(retry(Promise.resolve(1) as never), /`call` is a function that makes the call/);
});
