// The bounded reads (G-3, M-5): an answer whose length another party chooses is read with a bound.
// `jsonArrayElements` gives the same values as `JSON.parse` for each element, however the chunks
// cut the text, with each string cut to its bound and an element above its bound left out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { boundedText, jsonArrayElements } from "../../src/lib/bounded-read.ts";

/** A body that streams `text` in chunks of `size` bytes. */
function body(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) return c.close();
      c.enqueue(bytes.subarray(at, at + size));
      at += size;
    },
  });
}

async function elements(text: string, size: number, stringMax = 1 << 20, elementMax = 1 << 22): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const e of jsonArrayElements(body(text, size), { stringMax, elementMax })) out.push(e);
  return out;
}

test("jsonArrayElements gives each element as JSON.parse does, for each size of chunk", async () => {
  const value = [
    { type: "a", text: 'quote " backslash \\ newline \n tab \t unicode \u00e9 \u4e2d pair 😀 escape \u0001' },
    [1, 2, { nested: [true, false, null, -1.5e3] }],
    { type: "submission-settled", error: { type: "x", message: "}{][,:" } },
  ];
  const text = ` [ ${value.map((v) => JSON.stringify(v)).join(" ,\n")} ] `;
  for (const size of [1, 2, 3, 5, 7, 64, 4096]) {
    assert.deepEqual(await elements(text, size), value, `chunks of ${size} bytes`);
  }
  assert.deepEqual(await elements("[]", 1), []);
});

test("jsonArrayElements cuts each string to its bound, never inside an escape or a surrogate pair", async () => {
  const long = "x".repeat(50) + "\\n".repeat(10) + "😀".repeat(10);
  const text = JSON.stringify([{ type: "t", text: JSON.parse(`"${long}"`), short: "ok" }]);
  for (const size of [1, 3, 8, 1024]) {
    const [e] = (await elements(text, size, 51)) as Array<{ text: string; short: string }>;
    assert.equal(e!.short, "ok");
    assert.equal(e!.text, "x".repeat(50), "the escape that would pass the bound is not kept");
    const [f] = (await elements(text, size, 71)) as Array<{ text: string }>;
    assert.equal(f!.text, "x".repeat(50) + "\n".repeat(10) + "", "a half pair is not kept");
    const [g] = (await elements(text, size, 72)) as Array<{ text: string }>;
    assert.equal(g!.text, "x".repeat(50) + "\n".repeat(10) + "😀");
  }
});

test("jsonArrayElements leaves out an element above its bound and reads on", async () => {
  const big = { type: "message-appended", parts: Array.from({ length: 200 }, (_, i) => ({ i, t: "y".repeat(20) })) };
  const text = JSON.stringify([{ type: "first" }, big, { type: "submission-settled" }]);
  assert.deepEqual(await elements(text, 13, 100, 1000), [{ type: "first" }, { type: "submission-settled" }]);
});

test("jsonArrayElements throws on a text that is not a whole JSON array of objects", async () => {
  for (const bad of ['{"a":1}', "[1,2]", '[{"a":"b"}', '[{"a":"b\\', '[{"a":1}] x', ""]) {
    await assert.rejects(elements(bad, 2), Error, bad);
  }
});

test("boundedText reads at most its bound: a declared length above it reads nothing, a stream past it is cancelled", async () => {
  assert.equal(await boundedText(new Response("hello"), 5), "hello");
  assert.equal(await boundedText(new Response("hello!"), 5), undefined);
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  assert.equal(await boundedText(new Response(endless), 10_000), undefined);
  assert.ok(cancelled);
  assert.equal(
    await boundedText(new Response("x", { headers: { "content-length": "99999999" } }), 10),
    undefined,
    "the declared length is read first",
  );
});
