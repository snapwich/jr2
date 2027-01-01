// The body of the calls of an exec: a head and bytes (ADR-0090).

import { test } from "node:test";
import assert from "node:assert/strict";
import { headAndBytes, readAtMost, readHeadAndBytes } from "../src/head-and-bytes.ts";

const bytes = (...n: number[]) => Uint8Array.from(n);

test("a head and bytes come back as they went", () => {
  const body = headAndBytes({ a: "é" }, [bytes(0, 255), bytes(), bytes(10)]);
  // Read at an offset of a larger buffer, as a part of a socket's buffer is.
  const moved = new Uint8Array(body.length + 3);
  moved.set(body, 3);
  assert.deepEqual(readHeadAndBytes(moved.subarray(3), 100), { head: { a: "é" }, bytes: bytes(0, 255, 10) });
  assert.deepEqual(readHeadAndBytes(headAndBytes({}), 100), { head: {}, bytes: bytes() });
});

test("a body that is no head and bytes is a fault", () => {
  const fault = (body: Uint8Array) => (readHeadAndBytes(body, 16) as { fault: string }).fault;
  assert.match(fault(bytes(0, 0)), /has no head/);
  assert.match(fault(bytes(0, 0, 0, 9, 123)), /ends in its head/);
  assert.match(fault(bytes(0, 0, 0, 1, 123)), /not JSON/);
  assert.match(fault(bytes(0, 0, 0, 3, 34, 255, 34)), /not JSON/, "a head that is not UTF-8");
  assert.match(fault(headAndBytes({ long: "x".repeat(20) })), /over the bound of 16/);
});

test("a body is read to its bound", async () => {
  const body = () => new Response("12345").body;
  assert.deepEqual(await readAtMost(body(), 5), new TextEncoder().encode("12345"));
  assert.equal(await readAtMost(body(), 4), undefined);
  assert.deepEqual(await readAtMost(null, 4), bytes());
});
