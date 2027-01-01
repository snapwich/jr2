// What a function asks for (ADR-0090): a request that the wire does not take is an error of the author, and it has no number.

import { test } from "node:test";
import assert from "node:assert/strict";
import { functionFrames, MAX_FRAMES_PER_SECOND } from "../../src/effects/function-wire.ts";
import type { ProgramOptions } from "../../src/effects/script-effect.ts";
import { asksOf } from "../../src/function/asks.ts";
import { shellOf } from "../../src/function/shell.ts";

const NO_BYTES = new Uint8Array(0);

function shell() {
  const sent: Uint8Array[] = [];
  const asks = asksOf((frame) => sent.push(frame));
  return { sent, $: shellOf({ asks, log: () => {}, cwd: "/work", leftMs: () => 1000 }) };
}

test("a request that the wire does not take throws in the function, and nothing is sent", async () => {
  const { $, sent } = shell();
  const refused: [call: () => Promise<unknown>, said: RegExp][] = [
    [() => $.read(""), /\$\.read\(""\): path: /],
    [() => $.read("a\0b"), /path: a path is at most 4096 bytes/],
    [() => $({ cwd: "" })`ls`, /\$: cwd: /],
    [() => $({ env: { "A-B": "1" } })`ls`, /\$: env\.A-B: /],
    [
      () => $({ env: { TOKEN: { secret: "x" } as never } })`ls`,
      /\$: env: TOKEN holds a secret, and `env` takes plain values — a Script holds no secret/,
    ],
    [() => $({ env: { CI: 1 as never } })`ls`, /\$: env: CI is not a string/],
    [() => $({ shell: true } as ProgramOptions)`ls`, /"shell" is not an option; the options are nothrow, cwd/],
    [() => $({ timeout: "5" as never })`ls`, /`timeout`: "5" is not a positive duration/],
    [() => $({ maxOutput: "17Mi" })`ls`, /at most "16Mi", and this one is "17Mi"/],
    [() => $({ stdin: "x".repeat((16 << 20) + 1) })`cat`, /`stdin` has 16777217 bytes, and its bound is 16 MiB/],
    [() => $.write("a", "x".repeat((1 << 20) + 1)), /the content has 1048577 bytes, and its bound is 1048576: raise/],
    [() => $.exec(["x".repeat(1 << 20)]), /its bound is 1 MiB: give a long text to a program on its `stdin`/],
    [() => $.exec([] as never), /there is no program to start/],
    [() => $.exec("npm test" as never), /`argv` is a list of texts/],
    [() => $`${""}`, /there is no program to start/],
  ];
  for (const [call, said] of refused) await assert.rejects(call, said);
  assert.deepEqual(sent, []);
  assert.throws(() => ($ as unknown as (text: string) => unknown)("npm test"), /\$ is a template: \$`npm test`/);
  await assert.rejects(() => $.sleep("1 minute" as never), /is not a positive duration/);
  assert.equal($.cwd, "/work");
});

test("one run of a Script makes at most 10,000 calls: the next one throws, says what to write, and is not sent (ADR-0090)", async () => {
  let sent = 0;
  const asks = {
    ask: async () => {
      sent += 1;
      return { answer: { call: "exists", exists: true }, body: NO_BYTES };
    },
  } as unknown as ReturnType<typeof asksOf>;
  const $ = shellOf({ asks, log: () => {}, cwd: "/work", leftMs: () => 1000 });
  for (let n = 0; n < 10_000; n++) await $.exists("a");
  const said =
    /this Script made 10000 calls, its programs and its file calls together, and it can make no more\. Start one program that works on many files/;
  await assert.rejects(() => $.exists("a"), said);
  await assert.rejects(() => $`ls`, said);
  assert.equal(sent, 10_000);
});

test("many short requests stay below the rate of the wire", async () => {
  const reader = functionFrames("script");
  const faults: unknown[] = [];
  let count = 0;
  const from = performance.now();
  const asks = asksOf((frame) => {
    const { frames, fault } = reader.push(frame);
    if (fault !== undefined) faults.push(fault);
    count += 1;
    const { head } = frames[0]!;
    if (head.frame !== "request") return;
    // The answer comes at once.
    queueMicrotask(() => asks.settle(head.request, { answer: { call: "exists", exists: true }, body: NO_BYTES }));
  });
  reader.push(Buffer.from([0, 0, 0, 19, 0, 0, 0, 0, ...Buffer.from('{"frame":"started"}')]));
  const calls = MAX_FRAMES_PER_SECOND;
  await Promise.all(Array.from({ length: calls }, () => asks.ask({ call: "exists", path: "a" }, NO_BYTES, 0)));
  assert.equal(count, calls);
  assert.deepEqual(faults, []);
  // 500 at one time, and then 500 in one second.
  assert.ok(performance.now() - from > 900);
});
