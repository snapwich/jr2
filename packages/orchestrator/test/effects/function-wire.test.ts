// The wire of a function's pod (ADR-0058, ADR-0090). First the examples, judged by the shapes of the definition alone: an
// example that the reader of the frames or the check of a plain tree refuses has a head that a shape takes, so that no
// other check hides it. Then the same examples through the codec, and the rules of the codec that no example shows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { createServer } from "node:tls";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { dialPinned, peerProved, pinnedServerOptions } from "@jr2/agent-protocol/pinned-tls";
import { MAX_PROGRAM_OUTPUT_BYTES } from "../../src/effects/effector-wire.ts";
import {
  FROM_FUNCTION_BODY,
  FUNCTION_VALUE_BYTES,
  FUNCTION_VALUE_PATTERN,
  FromFunctionShape,
  MAX_ANSWER_BYTES,
  MAX_ASSEMBLY_TREE_BYTES,
  MAX_FEED_LINES_PER_SECOND,
  MAX_FRAMES_PER_SECOND,
  MAX_HEAD_BYTES,
  MAX_INPUT_BYTES,
  MAX_MESSAGE,
  MAX_SMALL_HEAD_BYTES,
  MAX_TREE_CHUNK_BYTES,
  MAX_TREE_DEPTH,
  MAX_TREE_VALUES,
  MAX_VALUE_BYTES,
  RATE_BURST_SECONDS,
  TO_FUNCTION_BODY,
  ToFunctionShape,
  encodeFrame,
  functionFrames,
  functionRates,
  orchestratorFrames,
  plainTreeOf,
  type FrameReader,
  type FromFunction,
  type FunctionKind,
  type FunctionOpened,
  type ToFunction,
} from "../../src/effects/function-wire.ts";

type End = "pod" | "orchestrator";
type Case = {
  name: string;
  to: End;
  head: { frame: string };
  body?: string;
  verdict: "accept" | "refuse";
  by?: "shape" | "tree" | "frame";
};
type Step = { from: End; value?: string; head?: { frame: string } };
const examples = JSON.parse(readFileSync(new URL("../../testdata/function-wire.json", import.meta.url), "utf8")) as {
  cases: Case[];
  raw: { name: string; hex: string; verdict: string; by?: string }[];
  sessions: { name: string; steps: Step[]; ends?: End; counts?: string }[];
};
const shapeTo = (to: End) => (to === "pod" ? ToFunctionShape : FromFunctionShape);

test("each frame that a shape judges has its verdict, and a good head reads as it is written", () => {
  for (const { name, to, head, verdict, by } of examples.cases) {
    const read = shapeTo(to).safeParse(head);
    assert.equal(read.success, by !== "shape", name);
    assert.equal(verdict === "refuse", by !== undefined, name);
    if (read.success) assert.deepEqual(read.data, head, name);
  }
});

test("each kind of frame has a good example, and a body is only on a frame that has a bound for it", () => {
  const kinds = (shape: "pod" | "orchestrator") =>
    new Set(examples.cases.filter((c) => c.to === shape && c.verdict === "accept").map((c) => c.head.frame));
  assert.deepEqual([...kinds("pod")].sort(), ["answer", "attach", "end", "refused", "start", "tree", "tree-end"]);
  const ofThePod = ["feed", "gone", "place", "request", "result", "started", "taken", "want-tree"];
  assert.deepEqual([...kinds("orchestrator")].sort(), ofThePod);
  for (const c of examples.cases) {
    const bounds: Partial<Record<string, number>> = c.to === "pod" ? TO_FUNCTION_BODY : FROM_FUNCTION_BODY;
    if (c.body === undefined || c.by === "frame") continue;
    assert.ok(Buffer.byteLength(c.body) <= (bounds[c.head.frame] ?? 0), c.name);
  }
});

test("each step of a session is the value or a frame that a shape takes, and a good session starts with the value", () => {
  for (const { name, steps, ends, counts } of examples.sessions) {
    assert.equal(ends === undefined, counts === undefined, name);
    if (ends === undefined) assert.ok(steps[0]!.value !== undefined && steps.at(-1)!.head?.frame === "end", name);
    for (const { from, value, head } of steps) {
      if (value === undefined) {
        assert.ok(shapeTo(from === "pod" ? "orchestrator" : "pod").safeParse(head).success, name);
        continue;
      }
      assert.match(value, FUNCTION_VALUE_PATTERN, name);
      assert.equal(Buffer.byteLength(value), FUNCTION_VALUE_BYTES, name);
    }
  }
});

// --- The codec ------------------------------------------------------------------------------------------

/** The bytes of a frame with no check, as a hostile end writes them. */
function rawFrame(head: unknown, body: string | Uint8Array = "", claimed?: number): Buffer {
  const text = Buffer.from(typeof head === "string" ? head : JSON.stringify(head));
  const bytes = Buffer.from(body as string);
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(text.length, 0);
  lengths.writeUInt32BE(claimed ?? bytes.length, 4);
  return Buffer.concat([lengths, text, bytes]);
}
const START = { frame: "start", function: "f", kind: "query", assembly: "0123456789ab" } as const;
const start: ToFunction = { ...START, address: { file: "workflows/a.ts", path: [{ actor: "ci" }] } };
const started = rawFrame({ frame: "started" });
const program = { call: "program", argv: ["npm", "test"], timeoutMs: 1000, maxOutput: 1024 } as const;
const requestOf = (request: number, ask: object = { call: "exists", path: "a" }) => ({
  frame: "request",
  request,
  ask,
});

/** A reader after the frames that a function has before its first request, and one push of these bytes. */
function push(bytes: Uint8Array, { kind = "script" as FunctionKind, opened = {} as FunctionOpened } = {}) {
  const reader = functionFrames(kind, opened);
  assert.equal(reader.push(started).fault, undefined);
  return reader.push(bytes);
}

test("each example goes through the codec with its verdict, and a good one comes back as it was", () => {
  for (const { name, to, head, body, verdict, by } of examples.cases) {
    const { frame, ask } = head as { frame: string; ask?: { call: string } };
    const first = { "want-tree": 1, started: 1, gone: 1, place: 1, start: 1, attach: 1 }[frame] === 1;
    const kind: FunctionKind = ask?.call === "effect" ? "query" : "script";
    // Each example is one frame, so `attach` admits the number that it has.
    const reader: FrameReader<unknown> = to === "pod" ? orchestratorFrames() : functionFrames(kind, { attach: true });
    if (!first) reader.push(to === "pod" ? encodeFrame(start) : started);
    const read = reader.push(rawFrame(head, body));
    if (by === "shape" || by === "frame") {
      assert.equal(read.fault?.reason, "frame", name);
      assert.deepEqual(read.frames, [], name);
      continue;
    }
    assert.equal(read.fault, undefined, `${name}: ${read.fault?.message}`);
    const [frameRead] = read.frames;
    assert.deepEqual(frameRead!.head, head, name);
    assert.equal(Buffer.from(frameRead!.body).toString(), body ?? "", name);
    assert.deepEqual(Buffer.from(encodeFrame(head as never, Buffer.from(body ?? ""))), rawFrame(head, body), name);
    if (body?.startsWith("{") || by === "tree")
      assert.equal("value" in plainTreeOf(frameRead!.body), verdict === "accept", name);
  }
});

test("each raw example has its verdict", () => {
  for (const { name, hex, verdict } of examples.raw) {
    const { frames, fault } = functionFrames("script").push(Buffer.from(hex.replaceAll(" ", ""), "hex"));
    assert.equal(frames.length === 1 && fault === undefined, verdict === "accept", name);
  }
});

test("each session goes through the two readers, and a bad one ends at its last frame for the reason that it counts", () => {
  for (const { name, steps, ends, counts } of examples.sessions) {
    if (counts === "value") continue; // The value comes before the frames, and the client reads it.
    const pod = orchestratorFrames();
    const opening = steps.find((s) => s.from === "orchestrator")!.head as { frame: string; kind?: FunctionKind };
    const orchestrator = functionFrames(opening.kind ?? "script", { attach: opening.frame === "attach" });
    for (const [i, { from, head }] of steps.entries()) {
      if (head === undefined) continue;
      // An answer that has a body has it in the cases; the frames of a session have none.
      const { frames, fault } = (from === "pod" ? orchestrator : pod).push(rawFrame(head));
      const bad = ends !== undefined && i === steps.length - 1;
      assert.equal(fault?.reason, bad ? counts : undefined, `${name}: ${fault?.message}`);
      assert.equal(frames.length, bad ? 0 : 1, name);
      if (head.frame === "end") orchestrator.end();
    }
  }
});

test("frames come out the same when their bytes come in parts of any size, and when they come together", () => {
  const body = Buffer.alloc(200_000, "x");
  const bytes = Buffer.concat([
    started,
    encodeFrame({ frame: "request", request: 1, ask: { call: "write", path: "a" } }, body),
    encodeFrame({ frame: "feed", text: "über" }),
    encodeFrame({ frame: "request", request: 2, ask: { call: "exists", path: "a" } }),
    encodeFrame({ frame: "result", outcome: "returned" }, Buffer.from("null")),
  ]);
  for (const size of [1, 2, 3, 7, 8, 9, 1000, 65_536, 65_537, bytes.length]) {
    const reader = functionFrames("script");
    const frames = [];
    for (let at = 0; at < bytes.length; at += size) {
      const part = Buffer.from(bytes.subarray(at, at + size));
      const read = reader.push(part);
      part.fill(0); // The reader keeps no view of the caller's bytes.
      assert.equal(read.fault, undefined);
      frames.push(...read.frames);
    }
    assert.deepEqual(
      frames.map(({ head }) => head.frame),
      ["started", "request", "feed", "request", "result"],
      `${size}`,
    );
    assert.ok(body.equals(frames[1]!.body));
    assert.equal(Buffer.from(frames[4]!.body).toString(), "null");
  }
});

test("the frames before a bad one come out with the fault, and the reader reads nothing after it", () => {
  const reader = functionFrames("script");
  const { frames, fault } = reader.push(Buffer.concat([started, rawFrame({ frame: "exec" }), started]));
  assert.deepEqual(
    frames.map(({ head }) => head),
    [{ frame: "started" }],
  );
  assert.equal(fault?.reason, "frame");
  assert.deepEqual(reader.push(started), { frames: [], fault });
  reader.end();
  assert.deepEqual(reader.push(started), { frames: [], fault });
});

test("a length past its bound is refused before one byte of the part comes, and the bound itself is good", () => {
  const lengths = (head: number, body: number) => {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt32BE(head, 0);
    bytes.writeUInt32BE(body, 4);
    return bytes;
  };
  assert.equal(functionFrames("script").push(lengths(MAX_HEAD_BYTES, 0)).fault, undefined);
  assert.match(functionFrames("script").push(lengths(MAX_HEAD_BYTES + 1, 0)).fault!.message, /its bound is 1048576/);
  assert.match(functionFrames("script").push(lengths(0xffffffff, 0xffffffff)).fault!.message, /its bound is 1048576/);

  // The head of a request whose body never comes: the length alone decides.
  const claims = (head: unknown, kind: FunctionKind, length: number) =>
    push(rawFrame(head, "", length), { kind }).fault?.reason;
  const write = requestOf(1, { call: "write", path: "a" });
  for (const [name, head, kind, bound] of [
    ["a stdin", requestOf(1, { ...program, stdin: true }), "script", MAX_PROGRAM_OUTPUT_BYTES],
    ["a write", write, "script", MAX_PROGRAM_OUTPUT_BYTES],
    ["a program with no stdin", requestOf(1, { ...program, stdin: false }), "script", 0],
    ["a read", requestOf(1, { call: "read", path: "a", maxOutput: 1 }), "script", 0],
    ["the input of a call", requestOf(1, { call: "effect", name: "runs" }), "query", MAX_INPUT_BYTES],
    ["a value", { frame: "result", outcome: "returned" }, "query", MAX_VALUE_BYTES],
    ["a function that threw", { frame: "result", outcome: "threw", message: "" }, "query", 0],
    ["a line of the feed", { frame: "feed", text: "" }, "query", 0],
  ] as const) {
    assert.equal(claims(head, kind, bound), undefined, name);
    assert.equal(claims(head, kind, bound + 1), "frame", name);
  }

  const toPod = (head: unknown, length: number) => {
    const reader = orchestratorFrames();
    if ((head as ToFunction).frame !== "start") reader.push(encodeFrame(start));
    return reader.push(rawFrame(head, "", length)).fault?.reason;
  };
  const answer = (given: object) => ({ frame: "answer", request: 1, answer: given });
  const exited = answer({ call: "program", outcome: "exited", code: 0, stdout: 3, stderr: 4, cut: false });
  for (const [name, head, least, most] of [
    ["an input", start, 0, MAX_INPUT_BYTES],
    ["a part of the tree", { frame: "tree" }, 0, MAX_TREE_CHUNK_BYTES],
    ["an answer of a call", answer({ call: "effect" }), 0, MAX_ANSWER_BYTES],
    ["the output of a program", exited, 7, 7],
    ["a file", answer({ call: "read", size: 5 }), 5, 5],
    ["an answer that a file was written", answer({ call: "write" }), 0, 0],
  ] as const) {
    assert.equal(toPod(head, least), undefined, name);
    assert.equal(toPod(head, most), undefined, name);
    assert.equal(toPod(head, most + 1), "frame", name);
    if (least > 0) assert.equal(toPod(head, least - 1), "frame", name);
  }
});

test("a value of the bound goes through, and `encodeFrame` refuses what the other end refuses", () => {
  const value = Buffer.alloc(MAX_VALUE_BYTES, "x");
  const result: FromFunction = { frame: "result", outcome: "returned" };
  const { frames } = push(encodeFrame(result, value));
  assert.equal(frames[0]!.body.length, MAX_VALUE_BYTES);
  assert.throws(() => encodeFrame(result, Buffer.alloc(MAX_VALUE_BYTES + 1)), RangeError);
  assert.throws(() => encodeFrame({ frame: "started" }, Buffer.alloc(1)), RangeError);
  assert.throws(() => encodeFrame({ frame: "answer", request: 1, answer: { call: "read", size: 2 } }), RangeError);
  const long: FromFunction = { frame: "request", request: 1, ask: { ...program, argv: ["x".repeat(MAX_HEAD_BYTES)] } };
  assert.throws(() => encodeFrame(long), RangeError);
});

test("the tree of an Assembly is bounded as a whole", () => {
  const reader = orchestratorFrames();
  reader.push(encodeFrame(start));
  const part = encodeFrame({ frame: "tree" }, Buffer.alloc(MAX_TREE_CHUNK_BYTES));
  for (let i = 0; i < MAX_ASSEMBLY_TREE_BYTES / MAX_TREE_CHUNK_BYTES; i++)
    assert.equal(reader.push(part).fault, undefined);
  assert.match(reader.push(encodeFrame({ frame: "tree" }, Buffer.alloc(1))).fault!.message, /the tree has more than/);
});

test("the pod reads `start` or `attach` first, one time, and nothing after `end`", () => {
  const read = (...heads: ToFunction[]) =>
    orchestratorFrames().push(Buffer.concat(heads.map((h) => encodeFrame(h)))).fault;
  assert.equal(read(start, { frame: "tree-end" }, { frame: "end" }), undefined);
  assert.equal(read({ frame: "end" })?.reason, "frame");
  assert.equal(read(start, { frame: "attach", function: "f" })?.reason, "frame");
  assert.equal(read(start, { frame: "tree-end" }, { frame: "tree" })?.reason, "frame");
  assert.equal(read(start, { frame: "end" }, { frame: "end" })?.reason, "late");
});

test("the frames of a pod come in their order", () => {
  const read = (opened: FunctionOpened, ...heads: unknown[]) =>
    functionFrames("script", opened).push(Buffer.concat(heads.map((h) => rawFrame(h)))).fault?.reason;
  const [want, on, gone] = [{ frame: "want-tree" }, { frame: "started" }, { frame: "gone" }];
  const none = { frame: "result", outcome: "no-function", message: "no such slot" };
  const threw = { frame: "result", outcome: "threw", message: "" };
  assert.equal(read({}, want, on, requestOf(1), threw), undefined);
  assert.equal(read({}, want, none), undefined);
  assert.equal(read({ attach: true }, none), undefined);
  assert.equal(read({}, want, want), "frame");
  assert.equal(read({}, on, want), "frame");
  assert.equal(read({}, on, on), "frame");
  const [full, place] = [
    { frame: "place", has: false },
    { frame: "place", has: true },
  ];
  assert.equal(read({}, want, full, place, on), undefined);
  assert.equal(read({ attach: true }, full, place, on), undefined);
  assert.equal(read({}, full, full), "frame");
  assert.equal(read({}, place), "frame");
  assert.equal(read({}, on, full), "frame");
  assert.equal(functionFrames("query").push(rawFrame(full)).fault?.reason, "frame");
  assert.equal(read({}, threw), "frame");
  assert.equal(read({}, { frame: "feed", text: "a" }), "frame");
  assert.equal(read({}, gone), "frame");
  assert.equal(read({ attach: true }, on, gone), "frame");
  assert.equal(read({ attach: true }, gone, on), "late");
  assert.equal(read({}, on, threw, { frame: "feed", text: "a" }), "late");
});

test("the numbers of the requests leave none out, but for the old ones after an `attach`", () => {
  const read = (opened: FunctionOpened, ...numbers: number[]) =>
    push(Buffer.concat(numbers.map((n) => rawFrame(requestOf(n)))), { opened }).fault?.reason;
  assert.equal(read({}, 1, 2, 3), undefined);
  assert.equal(read({}, 2), "frame");
  assert.equal(read({}, 1, 1), "frame");
  // The Orchestrator got requests to 5: the pod sends 2 and 4 again, and then 6 is new.
  const opened = { attach: true, last: 5 };
  assert.equal(read(opened, 2, 4, 6, 7), undefined);
  assert.equal(read(opened, 6, 7), undefined);
  assert.equal(read(opened, 4, 2), "frame");
  assert.equal(read(opened, 2, 2), "frame");
  assert.equal(read(opened, 2, 7), "frame");
  assert.equal(read(opened, 6, 5), "frame");
  // With no last number, only the order is known.
  assert.equal(read({ attach: true }, 3, 9), undefined);
  assert.equal(read({ attach: true }, 9, 3), "frame");
});

test("a pod that asks for what the other kind of pod asks for is refused by name", () => {
  const program1 = rawFrame(requestOf(1, program));
  assert.equal(push(program1, { kind: "query" }).fault?.reason, "request");
  assert.equal(push(program1, { kind: "script" }).fault, undefined);
});

test("after `end`, the first byte is late, also the rest of a frame that began before it", () => {
  const reader = functionFrames("script");
  reader.push(started.subarray(0, 10));
  reader.end();
  assert.deepEqual(reader.push(new Uint8Array(0)), { frames: [] });
  assert.equal(reader.push(started.subarray(10)).fault?.reason, "late");
});

test("a pod that sends more frames or lines than the rate is refused, and one that keeps the rate is not", () => {
  const over = (one: Uint8Array | ((n: number) => Uint8Array), perSecond: number) => {
    let time = 0;
    const reader = functionFrames("script", { rates: functionRates(() => time) });
    reader.push(started);
    const send = (n: number) => reader.push(typeof one === "function" ? one(n) : one).fault;
    let n = 0;
    // The rate for a long time, one frame after the other.
    for (; n < perSecond * 30; ) {
      time += 1000 / perSecond;
      assert.equal(send(++n), undefined);
    }
    // Then nothing for a long time, and the frames of ten seconds at one time.
    time += 60_000;
    for (let i = 0; i < perSecond * RATE_BURST_SECONDS; i++) assert.equal(send(++n), undefined);
    return send(++n);
  };
  const line = rawFrame({ frame: "feed", text: "a" });
  assert.match(over(line, MAX_FEED_LINES_PER_SECOND)!.message, /100 lines of the feed/);
  assert.match(over((n) => rawFrame(requestOf(n)), MAX_FRAMES_PER_SECOND)!.message, /1000 frames/);
});

test("the JSON of a pod above the rate makes the caller wait, and is no fault; the bytes of a program and of a file do not count", () => {
  let time = 0;
  const rates = functionRates(() => time);
  const script = functionFrames("script", { rates });
  script.push(started);
  const argv = { ...program, argv: ["x".repeat(MAX_HEAD_BYTES - 200)] };
  for (let n = 1; n <= 2; n++) assert.equal(script.push(rawFrame(requestOf(n, argv))).fault, undefined);
  assert.equal(rates.wait(), 0);
  assert.equal(script.push(rawFrame(requestOf(3, argv))).fault, undefined);
  // One head of about 1 MiB is above what one second gives: about half a second.
  const wait = rates.wait();
  assert.ok(wait > 450 && wait <= 500, `${wait} ms`);
  time += wait;
  assert.equal(rates.wait(), 0);
  time += 1000;
  const write = requestOf(4, { call: "write", path: "a" });
  assert.equal(script.push(rawFrame(write, "x".repeat(8 << 20))).fault, undefined);
  assert.equal(rates.wait(), 0);

  const calls = functionRates(() => time);
  const query = functionFrames("query", { rates: calls });
  query.push(started);
  for (let n = 1; n <= 3; n++) {
    const call = requestOf(n, { call: "effect", name: "a" });
    assert.equal(query.push(rawFrame(call, "x".repeat(MAX_INPUT_BYTES))).fault, undefined);
  }
  assert.ok(calls.wait() > 450, `${calls.wait()} ms`);
});

test("only the head of a program can be long: each other head of a pod has at most 32 KiB, which holds its longest text", () => {
  const padded = (head: unknown, bytes: number) => rawFrame(JSON.stringify(head).padEnd(bytes));
  const reader = () => {
    const made = functionFrames("script");
    made.push(started);
    return made;
  };
  const feed = { frame: "feed", text: "a" };
  assert.equal(reader().push(padded(feed, MAX_SMALL_HEAD_BYTES)).fault, undefined);
  const fault = reader().push(padded(feed, MAX_SMALL_HEAD_BYTES + 1)).fault;
  assert.deepEqual(fault, {
    reason: "frame",
    message: "the head of a `feed` frame has 32769 bytes, and its bound is 32768",
  });
  assert.equal(reader().push(padded(requestOf(1, program), MAX_HEAD_BYTES)).fault, undefined);
  const exists = requestOf(1, { call: "exists", path: "a" });
  assert.match(reader().push(padded(exists, MAX_SMALL_HEAD_BYTES + 1)).fault!.message, /its bound is 32768/);
  // A control character has 6 bytes in JSON.
  const threw: FromFunction = { frame: "result", outcome: "threw", message: "\u0001".repeat(MAX_MESSAGE) };
  assert.equal(reader().push(encodeFrame(threw)).fault, undefined);
  const path: FromFunction = { frame: "request", request: 1, ask: { call: "exists", path: "\u0001".repeat(4096) } };
  assert.equal(reader().push(encodeFrame(path)).fault, undefined);
});

test("no bytes make a reader throw, and a fault is one bounded line with no control character", () => {
  const hostile = (text: string) => push(rawFrame(text)).fault!;
  for (const fault of [
    hostile(`{"frame":"started","${"k".repeat(10_000)}":1}`),
    hostile('{"frame":"started","\\u001b[31m\\n\\u2028\\ud800":1}'),
    hostile(
      '{"frame":"request","request":1,"ask":{"call":"program","argv":["a"],"timeoutMs":1,"maxOutput":1,"env":{"__proto__":"x"}}}',
    ),
    hostile("[".repeat(500_000)),
    hostile("[".repeat(400_000) + "]".repeat(400_000)),
    hostile("null"),
    hostile('"started"'),
  ]) {
    assert.equal(fault.reason, "frame");
    assert.ok(fault.message.length < 400);
    assert.match(fault.message, /^[^\p{C}\p{Zl}\p{Zp}]+$/u);
  }
  // Bytes with no plan. The seed is fixed, so a failure comes again.
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  for (let round = 0; round < 300; round++) {
    const good = Buffer.concat([started, rawFrame(requestOf(1, program)), rawFrame({ frame: "feed", text: "a" })]);
    for (let i = 0; i < 3; i++) good[next() % good.length] = next() & 0xff;
    for (const reader of [functionFrames("script"), orchestratorFrames()]) {
      reader.push(good.subarray(0, round));
      reader.push(good.subarray(round));
    }
  }
});

// --- The plain tree ---------------------------------------------------------------------------------------

const treeOf = (text: string | Uint8Array) => plainTreeOf(Buffer.from(text as string));
const reasonOf = (text: string | Uint8Array) => {
  const read = treeOf(text);
  return "reason" in read ? read.reason : undefined;
};

test("a plain tree comes out as JSON gives it", () => {
  const value = { a: [1, -0.5, true, null, "ü"], toString: "x", b: { c: {} } };
  assert.deepEqual(treeOf(JSON.stringify(value)), { value });
  assert.deepEqual(treeOf("null"), { value: null });
  // The last of two equal keys counts, and an earlier one is nowhere.
  assert.deepEqual(treeOf('{"a":{"constructor":1},"a":2}'), { value: { a: 2 } });
});

test("a value is at most 64 deep and has at most 200000 values", () => {
  const nested = (depth: number, inside = "") => "[".repeat(depth) + inside + "]".repeat(depth);
  assert.equal(reasonOf(nested(MAX_TREE_DEPTH, "1")), undefined);
  assert.match(reasonOf(nested(MAX_TREE_DEPTH + 1))!, /64 deep/);
  assert.match(reasonOf('{"a":'.repeat(MAX_TREE_DEPTH + 1) + "1" + "}".repeat(MAX_TREE_DEPTH + 1))!, /64 deep/);
  assert.match(reasonOf(nested(500_000))!, /64 deep/);
  const wide = (values: number) => JSON.stringify(Array(values - 1).fill(0));
  assert.equal(reasonOf(wide(MAX_TREE_VALUES)), undefined);
  assert.match(reasonOf(wide(MAX_TREE_VALUES + 1))!, /200000 values/);
  assert.match(reasonOf(`[${"[],".repeat(MAX_TREE_VALUES)}[]]`)!, /200000 values/);
});

test("a key that can change a prototype is refused at each depth, also when it is written with an escape", () => {
  for (const key of ["__proto__", "constructor", "prototype", "\\u005f_proto__"]) {
    assert.match(reasonOf(`{"${key}":1}`)!, /the value has the key/, key);
    assert.match(reasonOf(`[[{"a":{"${key}":null}}]]`)!, /the value has the key/, key);
  }
  assert.equal(reasonOf('{"a":"__proto__"}'), undefined);
});

test("bytes that are not UTF-8 or not JSON are no plain tree", () => {
  assert.match(reasonOf(Buffer.from([0x22, 0xc3, 0x28, 0x22]))!, /not UTF-8/);
  // An overlong form, a surrogate in UTF-8, and a text that ends in a character.
  for (const bad of [
    [0xc0, 0xaf],
    [0xed, 0xa0, 0x80],
    [0xe2, 0x82],
  ]) {
    assert.match(reasonOf(Buffer.from([0x22, ...bad, 0x22]))!, /not UTF-8/);
  }
  for (const bad of ["", " ", "{", "1 2", "undefined", "NaN", "{a:1}", "\ufeff1"])
    assert.match(reasonOf(bad)!, /not JSON/, bad);
  assert.match(reasonOf("[1e999]")!, /not finite/);
});

// --- Over the TLS of the wire -----------------------------------------------------------------------------

test("a session goes over a real connection with the TLS of the wire, with a body of 16 MiB in one of its frames", async (t) => {
  // The pod is the server. The certificate that each side shows and the check of each key are the real ones; that the
  // Orchestrator does not trust the key of the pod is for the test of its client.
  const own = makeKeyCert();
  const pod = makeKeyCert();
  const value = "ab".repeat(32);
  const content = Buffer.alloc(MAX_PROGRAM_OUTPUT_BYTES, "0123456789");
  const server = createServer({ ...pinnedServerOptions(pod, own.publicKey) }, (socket) => {
    assert.ok(peerProved(socket, own.publicKey));
    const reader = orchestratorFrames();
    const seen: string[] = [];
    socket.on("error", () => {});
    socket.on("data", (bytes: Buffer) => {
      const { frames, fault } = reader.push(bytes);
      for (const { head, body } of frames) {
        seen.push(head.frame);
        if (head.frame === "start") {
          socket.write(encodeFrame({ frame: "started" }));
          socket.write(encodeFrame({ frame: "request", request: 1, ask: { call: "write", path: "a" } }, content));
        }
        if (head.frame === "answer") {
          assert.ok(content.equals(body));
          socket.write(encodeFrame({ frame: "result", outcome: "returned" }, Buffer.from(JSON.stringify(seen))));
        }
        if (head.frame === "end") socket.end();
      }
      if (fault !== undefined) socket.destroy();
    });
    socket.write(value);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const { port } = server.address() as AddressInfo;
  const socket = await dialPinned(connect(port, "127.0.0.1"), { own, peerKey: pod.publicKey });
  t.after(() => socket.destroy());
  const reader = functionFrames("script");
  let before = Buffer.alloc(0);
  let result: unknown;
  for await (const chunk of socket as AsyncIterable<Buffer>) {
    let bytes = chunk;
    if (before.length < FUNCTION_VALUE_BYTES) {
      before = Buffer.concat([before, chunk]);
      if (before.length < FUNCTION_VALUE_BYTES) continue;
      assert.equal(before.subarray(0, FUNCTION_VALUE_BYTES).toString(), value);
      bytes = before.subarray(FUNCTION_VALUE_BYTES);
      socket.write(encodeFrame({ ...start, kind: "script", cwd: "/work" }, Buffer.from("{}")));
    }
    const { frames, fault } = reader.push(bytes);
    assert.equal(fault, undefined, fault?.message ?? "");
    for (const { head, body } of frames) {
      if (head.frame === "request") {
        assert.ok(content.equals(body));
        const answer = { call: "read", size: body.length } as const;
        socket.write(encodeFrame({ frame: "answer", request: head.request, answer }, body));
      }
      if (head.frame === "result") {
        result = plainTreeOf(body);
        socket.write(encodeFrame({ frame: "end" }));
        reader.end();
      }
    }
  }
  assert.deepEqual(result, { value: ["start", "answer"] });
});
