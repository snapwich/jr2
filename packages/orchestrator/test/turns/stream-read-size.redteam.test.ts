// REDTEAM G-3 (validation, 2026-12-20). Proves: the Orchestrator's read of a Harness's stream has no
// bound. `wait` reads each answer whole (`res.json()`, harness-client.ts), and the stream carries
// each message's text and each Settlement's `error.message` as the Harness has them. For a guest
// harness, both are bytes of the Sandbox (`claude-turn.ts`: `heard()` appends the text that `claude`
// wrote, and a `result` text becomes the error message; the report's H-6 and M-8). So one Sandbox
// sets how much memory the Instance's one Orchestrator spends on a read, and how long the fault
// text is that goes to the Machine.
// The test serves a real HTTP answer on loopback, as a Harness would, and runs the real client.
// The fix: the client reads the answer as it comes and keeps about one element of it, with each
// string cut (`jsonArrayElements`, STREAM_STRING_MAX), and a Settlement's message is cut at
// SETTLEMENT_MESSAGE_MAX. Both assertions failed before it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHarnessClient } from "../../src/turns/harness-client.ts";

const MIB = 1024 * 1024;

test("REDTEAM G-3: a stream answer of any size is read in bounded memory, and a Settlement's message is cut before it is the fault", async () => {
  const messageBytes = Number(process.env.REDTEAM_MESSAGE_BYTES ?? 200 * MIB);
  const errorBytes = Number(process.env.REDTEAM_ERROR_BYTES ?? 8 * MIB);
  // One `message-appended` event with a long text, then the Settlement with a long error message.
  const head = Buffer.from(
    `[{"type":"message-appended","conversationId":"inst-1","position":{"batch":0,"index":0},` +
      `"message":{"id":"m-1","role":"assistant","parts":[{"type":"text","state":"done","text":"`,
  );
  const tail = Buffer.from(
    `"}]}},{"type":"submission-settled","conversationId":"inst-1","position":{"batch":1,"index":0},` +
      `"submissionId":"sub-1","outcome":"failed","error":{"type":"turn-failed","message":"${"e".repeat(errorBytes)}"}}]`,
  );
  const chunk = Buffer.alloc(MIB, "a");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "stream-next-offset": "2" });
    res.write(head);
    let left = messageBytes;
    const more = () => {
      while (left > 0) {
        const part = left >= MIB ? chunk : chunk.subarray(0, left);
        left -= part.length;
        if (!res.write(part)) return void res.once("drain", more);
      }
      res.end(tail);
    };
    more();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = createHarnessClient({ baseUrl, fetch: globalThis.fetch, backoffInitialMs: 1, backoffMaxMs: 4 });
  globalThis.gc?.();
  const before = process.memoryUsage().rss;
  let peak = before;
  const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
  const started = Date.now();
  const fault = await client
    .wait({ streamUrl: `${baseUrl}/agents/coder/inst-1`, offset: "0", submissionId: "sub-1" } as never)
    .then(
      () => undefined,
      (err: Error) => err,
    );
  clearInterval(watch);
  server.close();
  console.log(
    `G-3: a stream answer of ${messageBytes + errorBytes} bytes was read in ${Date.now() - started} ms; rss before ` +
      `${Math.round(before / MIB)} MiB, peak ${Math.round(peak / MIB)} MiB; the fault's message is ` +
      `${fault?.message.length} characters`,
  );
  assert.ok(fault, "the Settlement is `failed`, so `wait` throws its fault");
  assert.ok(fault.message.length <= 64 * 1024, `the fault's message is ${fault.message.length} characters`);
  // The bound is below the answer's size and far above what a bounded read holds (about 35 MiB alone, about 80 MiB
  // when the other packages' tests load the host): a read of the whole answer holds more than its 208 MiB.
  assert.ok(
    peak - before <= 128 * MIB,
    `the read raised the Orchestrator's rss by ${Math.round((peak - before) / MIB)} MiB`,
  );
});
