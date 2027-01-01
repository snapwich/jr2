// The room for the large answers of the Effectors (ADR-0068): how many are read at one time, and what waits.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { answerRoom, LARGE_ANSWERS_AT_ONCE, readAnswer, SMALL_ANSWER_BYTES } from "../../src/effects/answer-room.ts";
import { createEffectorClient, instanceEffectorTransport } from "../../src/effects/effector-wire.ts";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";

const PART = 64 << 10;

/** An answer of an Effector whose bytes a test counts as they are read. */
function answerOf(text: string, onRead: () => void = () => {}): { response: Response; read: () => number } {
  const bytes = Buffer.from(text);
  let read = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(bytes.subarray(read, read + PART)));
        read = Math.min(bytes.length, read + PART);
        onRead();
        if (read === bytes.length) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { response: new Response(body, { status: 200 }), read: () => read };
}

const settled = (id: string, length: number): string =>
  JSON.stringify({
    effect: id,
    replica: { name: "e-0", address: "e:8444" },
    state: "settled",
    output: {
      outcome: "response",
      status: 200,
      headers: {},
      contentType: "text/plain",
      size: length,
      body: "x".repeat(length),
    },
  });

test("many large answers are ready at one time: the Orchestrator reads a few of them, the others wait at the Effector, and a small one waits for none", async () => {
  const key = makeKeyCert();
  const answers = new Map<string, ReturnType<typeof answerOf>>();
  let most = 0;
  const count = () => {
    const reads = [...answers.values()].map((a) => a.read());
    most = Math.max(most, reads.filter((read) => read > SMALL_ANSWER_BYTES + PART && read < 2 << 20).length);
  };
  for (let n = 0; n < 12; n++) answers.set(`large-${n}`, answerOf(settled(`large-${n}`, 2 << 20), count));
  answers.set("small", answerOf(settled("small", 1000)));
  const client = createEffectorClient({
    transport: instanceEffectorTransport({
      own: key,
      effectorKey: key.publicKey,
      address: "e:8444",
      fetch: async (url) => {
        const { response } = answers.get(String(url).split("/").at(-1)!)!;
        return response;
      },
    }),
  });
  const { signal } = new AbortController();
  const order: string[] = [];
  await Promise.all(
    [...answers.keys()].map(async (id) => {
      const state = await client.poll({ name: "e-0", address: "e:8444" }, id, signal);
      assert.equal((state.output as { body: string }).body.length, id === "small" ? 1000 : 2 << 20);
      order.push(id);
    }),
  );
  assert.equal(order.length, 13);
  assert.equal(order[0], "small");
  assert.equal(most, LARGE_ANSWERS_AT_ONCE);
});

test("a place is free only in the next turn of the event loop, when the reader of the answer made its outcome", async () => {
  const room = answerRoom(1);
  const large = () => answerOf("x".repeat(SMALL_ANSWER_BYTES + 2 * PART)).response.body;
  const seen: string[] = [];
  const first = readAnswer(large(), 1 << 20, { room }).then(() => {
    seen.push("first");
    return Promise.resolve().then(() => seen.push("its outcome"));
  });
  const second = readAnswer(large(), 1 << 20, { room }).then(() => seen.push("second"));
  await Promise.all([first, second]);
  assert.deepEqual(seen, ["first", "its outcome", "second"]);
});

test("an answer that is too long, one that breaks and one that nobody wants any more leave their places", async () => {
  const room = answerRoom(1);
  const size = SMALL_ANSWER_BYTES + 4 * PART;
  const large = () => answerOf("x".repeat(size)).response.body;
  assert.equal(await readAnswer(large(), size - 1, { room }), undefined);
  let parts = 0;
  const breaks = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++parts > 6) controller.error(new Error("the connection broke"));
      else controller.enqueue(new Uint8Array(PART));
    },
  });
  await assert.rejects(readAnswer(breaks, size, { room }), /the connection broke/);

  await nextTurn();
  const free = await room.take();
  const leaves = new AbortController();
  const gone = readAnswer(large(), size, { room, signal: leaves.signal });
  const waits = readAnswer(large(), size, { room });
  await nextTurn();
  leaves.abort(new Error("its state exited"));
  await assert.rejects(gone, /its state exited/);
  free();
  assert.equal((await waits)?.length, size);
  await nextTurn();
  (await room.take())();
});
