// The filter of the stdout of `claude` (ADR-0086, H-6): it keeps each string of JSON up to its
// bound and puts a short string in place of a longer one, a line after the filter or before it above
// its bound is a fault, and its memory does not grow with the input.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import {
  ClaudeLineFilter,
  MAX_CLAUDE_LINE,
  MAX_KEPT_STRING,
  MAX_RAW_LINE,
  notKeptText,
  type LineFilterOptions,
} from "../../src/claude-code/claude-line-filter.ts";
import { GuestClaudeProcess } from "../../src/claude-code/claude-process.ts";
import type { Spawned, SpawnExit } from "../../src/guest/spawner.ts";

const MiB = 1024 * 1024;

/** A small, seeded random source (mulberry32), so that a failure can be run again. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The characters of the random strings: quotes, backslashes, controls, and UTF-8 of 2, 3 and 4 bytes. */
const ALPHABET = [
  '"',
  "\\",
  "/",
  "\n",
  "\t",
  "\u0000",
  "\u001f",
  "a",
  "Z",
  " ",
  "é",
  "€",
  "中",
  "😀",
  "{",
  "}",
  ":",
  ",",
];

/**
 * A random JSON value as text, and the value that the filter gives for it: each string whose body is
 * above `bound` bytes becomes the text that the filter puts in its place. Each character of a string
 * is written plain, or escaped as `\uXXXX`, by chance, so the text has each escape form.
 */
function arbitrary(
  rnd: () => number,
  bound: number,
  longStrings: boolean,
  depth = 0,
): { text: string; value: unknown } {
  const pick = rnd();
  const str = (): { text: string; value: string } => {
    const max = longStrings ? bound * 3 : bound / 4;
    const n = Math.floor(rnd() * max);
    let s = "";
    let body = "";
    for (let k = 0; k < n; k++) {
      const c = ALPHABET[Math.floor(rnd() * ALPHABET.length)]!;
      s += c;
      if (rnd() < 0.2 && c.length === 1) body += `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
      else body += JSON.stringify(c).slice(1, -1);
    }
    const bytes = Buffer.byteLength(body);
    if (!longStrings) assert.ok(bytes <= bound, "a short string is within the bound");
    return { text: `"${body}"`, value: bytes > bound ? notKeptText(bytes) : s };
  };
  if (depth > 3 || pick < 0.15) return { text: "null", value: null };
  if (pick < 0.25) return { text: "true", value: true };
  if (pick < 0.35) {
    const x = Math.round((rnd() - 0.5) * 1e6) / 100;
    return { text: JSON.stringify(x), value: x };
  }
  if (pick < 0.6) return str();
  if (pick < 0.8) {
    const items = Array.from({ length: Math.floor(rnd() * 5) }, () => arbitrary(rnd, bound, longStrings, depth + 1));
    return { text: `[${items.map((i) => i.text).join(",")}]`, value: items.map((i) => i.value) };
  }
  const value: Record<string, unknown> = {};
  const parts: string[] = [];
  for (let k = Math.floor(rnd() * 5); k > 0; k--) {
    // A key is a string too: a long key becomes the same text, and the last such value wins.
    const key = str();
    const item = arbitrary(rnd, bound, longStrings, depth + 1);
    parts.push(`${key.text}:${item.text}`);
    value[key.value] = item.value;
  }
  return { text: `{${parts.join(",")}}`, value };
}

/** The input in chunks of the given sizes, in turn. */
function chunked(input: Buffer, sizes: number[]): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 0, k = 0; at < input.length; k++) {
    const n = Math.max(1, sizes[k % sizes.length]!);
    out.push(input.subarray(at, at + n));
    at += n;
  }
  return out;
}

function filtered(chunks: Buffer[], options: LineFilterOptions): { out: Buffer; fault: string | undefined } {
  const filter = new ClaudeLineFilter(options);
  const parts = chunks.map((c) => filter.write(c));
  return { out: Buffer.concat(parts), fault: filter.fault };
}

const CHUNKINGS: number[][] = [[1], [2], [3, 1, 7], [64], [1_000_000]];

test("the filter passes each line with no long string as it is, at each chunking", () => {
  const bound = 64;
  const rnd = random(1);
  for (let round = 0; round < 200; round++) {
    const lines = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => arbitrary(rnd, bound, false));
    const input = Buffer.from(lines.map((l) => `${l.text}\n`).join(""));
    for (const sizes of [...CHUNKINGS, [1 + Math.floor(rnd() * 20)]]) {
      const { out, fault } = filtered(chunked(input, sizes), { maxString: bound });
      assert.equal(fault, undefined);
      assert.ok(out.equals(input), `round ${round}, chunks of ${sizes}: the bytes changed`);
    }
  }
});

test("the filter puts the text in place of each string above the bound, keys too, and keeps the rest, at each chunking", () => {
  const bound = 32;
  const rnd = random(2);
  let replaced = 0;
  for (let round = 0; round < 200; round++) {
    const lines = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => arbitrary(rnd, bound, true));
    const input = Buffer.from(lines.map((l) => `${l.text}\n`).join(""));
    for (const sizes of [...CHUNKINGS, [1 + Math.floor(rnd() * 20)]]) {
      const { out, fault } = filtered(chunked(input, sizes), { maxString: bound });
      assert.equal(fault, undefined);
      if (!out.equals(input)) replaced++;
      const got = out.toString("utf8").split("\n");
      assert.equal(got.pop(), "", "the output ends with the newline of the last line");
      assert.equal(got.length, lines.length);
      got.forEach((line, k) => {
        assert.deepEqual(JSON.parse(line), lines[k]!.value, `round ${round}, chunks of ${sizes}, line ${k}`);
      });
    }
  }
  assert.ok(replaced > 100, `only ${replaced} cases had a long string`);
});

test("escapes: a quote, a backslash and a \\u0022 in a string do not end it, and a string that ends with a backslash pair ends", () => {
  const bound = 8;
  const long = "x".repeat(20);
  const cases: [string, unknown][] = [
    [`{"a":"x\\"y"}`, { a: 'x"y' }],
    [`{"a":"x\\\\"}`, { a: "x\\" }],
    [`{"a":"\\\\\\""}`, { a: '\\"' }],
    [`{"a":"\\u0022"}`, { a: '"' }],
    [`{"a":"${long}\\\\","b":1}`, { a: notKeptText(22), b: 1 }],
    [`{"a":"${long}\\\\\\"","b":1}`, { a: notKeptText(24), b: 1 }],
    [`{"a":"${long}\\u0022${long}","b":"\\\\"}`, { a: notKeptText(46), b: "\\" }],
    [`["\\\\","\\\\\\\\",""]`, ["\\", "\\\\", ""]],
  ];
  for (const [text, value] of cases) {
    for (const sizes of CHUNKINGS) {
      const { out, fault } = filtered(chunked(Buffer.from(`${text}\n`), sizes), { maxString: bound });
      assert.equal(fault, undefined);
      assert.deepEqual(JSON.parse(out.toString("utf8")), value, `${text}, chunks of ${sizes}`);
    }
  }
});

test("a raw newline in a string ends the line and the string: the next line is read from its start", () => {
  const bound = 8;
  for (const sizes of CHUNKINGS) {
    const short = filtered(chunked(Buffer.from('{"a":"ab\n{"b":"c"}\n'), sizes), { maxString: bound });
    assert.equal(short.out.toString(), '{"a":"ab\n{"b":"c"}\n', `chunks of ${sizes}`);
    const long = filtered(chunked(Buffer.from(`{"a":"${"y".repeat(30)}\n{"b":"c\\"d"}\n`), sizes), {
      maxString: bound,
    });
    assert.equal(long.out.toString(), `{"a":"${notKeptText(30)}\n{"b":"c\\"d"}\n`, `chunks of ${sizes}`);
    // An escape that a newline cuts does not reach the next line.
    const cut = filtered(chunked(Buffer.from('"a\\\n"b"\n'), sizes), { maxString: bound });
    assert.equal(cut.out.toString(), '"a\\\n"b"\n', `chunks of ${sizes}`);
  }
});

test("a line above the bound after the filter is the 16 MiB fault; a line above the raw bound is the raw fault", () => {
  // Small bounds, the same rules as the constants.
  const options = { maxString: 8, maxLine: 256, maxRawLine: 1024 };
  const many = `[${Array.from({ length: 60 }, () => '"abc"').join(",")}]\n`;
  assert.match(filtered([Buffer.from(many)], options).fault ?? "", /a line of more than .* MiB on its stdout, so/);
  // Long strings: the line after the filter is short, and the raw line is long.
  const longs = (n: number) => `[${Array.from({ length: n }, () => `"${"z".repeat(100)}"`).join(",")}]\n`;
  assert.equal(
    filtered([Buffer.from(longs(5))], options).fault,
    undefined,
    "5 long strings in a line of 517 bytes pass",
  );
  const raw = filtered([Buffer.from(longs(11))], { ...options, maxLine: 1000 });
  assert.match(raw.fault ?? "", /before the strings above/);
  assert.equal(raw.out.length, 0, "the chunk of the fault passes no byte");
  // Each line is counted from its newline.
  const lines = Array.from({ length: 50 }, () => '"abc"\n').join("");
  assert.equal(filtered(chunked(Buffer.from(lines), [7]), options).fault, undefined);
  // After a fault, nothing more passes.
  const after = new ClaudeLineFilter(options);
  after.write(Buffer.from(many));
  assert.equal(after.write(Buffer.from('"a"\n')).length, 0);
});

test("the constants: 4 MiB per string, 16 MiB per line after the filter, 128 MiB per line before it", () => {
  assert.equal(MAX_KEPT_STRING, 4 * MiB);
  assert.equal(MAX_CLAUDE_LINE, 16 * MiB);
  assert.equal(MAX_RAW_LINE, 128 * MiB);
  assert.equal(notKeptText(37_000_000), "[jr2: a string of 37000000 bytes is not kept]");
});

/** Feed `chunks` of a generator to a filter with the default bounds, and sample the heap. */
function feed(next: (k: number) => Buffer | undefined): { fault: string | undefined; rise: number; passed: number } {
  global.gc?.();
  const base = process.memoryUsage();
  let peak = 0;
  let passed = 0;
  const filter = new ClaudeLineFilter();
  for (let k = 0; filter.fault === undefined; k++) {
    const chunk = next(k);
    if (!chunk) break;
    passed += filter.write(chunk).length;
    if (k % 8 === 0) {
      const now = process.memoryUsage();
      peak = Math.max(
        peak,
        now.heapUsed + now.external + now.arrayBuffers - (base.heapUsed + base.external + base.arrayBuffers),
      );
    }
  }
  return { fault: filter.fault, rise: peak, passed };
}

test("H-6: a line of one string of 256 MiB with no end holds at most the bound of a string, and ends at the raw bound", () => {
  const chunk = Buffer.alloc(MiB, 0x61);
  const open = Buffer.from('{"type":"user","x":"');
  const { fault, rise, passed } = feed((k) => (k === 0 ? open : k <= 256 ? chunk : undefined));
  console.log(`a string of 256 MiB with no end: ${(rise / MiB).toFixed(1)} MiB rise, ${passed} bytes passed; ${fault}`);
  assert.match(fault ?? "", /a line of more than 128 MiB on its stdout, before the strings above 4 MiB are left out/);
  assert.equal(passed, open.length, "only the bytes before the string passed");
  // The held string (4 MiB, in a buffer that grows by doubling) and one chunk.
  assert.ok(rise < 24 * MiB, `the filter held ${(rise / MiB).toFixed(1)} MiB`);
});

test("H-6: a line of 256 MiB with no string ends at 16 MiB after the filter", () => {
  const chunk = Buffer.alloc(MiB, 0x61);
  const { fault, passed } = feed((k) => (k < 256 ? chunk : undefined));
  assert.match(fault ?? "", /a line of more than 16 MiB on its stdout, so the Turn fails/);
  assert.equal(passed, 16 * MiB, "the bytes up to the bound passed, and the chunk of the fault did not");
});

/** A fake spawn of the guest agent: what the SDK's stream does with it. */
function fakeSpawned(): { spawned: Spawned; paused: () => number; exit: (e: SpawnExit) => void; signals: string[] } {
  let exit!: (e: SpawnExit) => void;
  let paused = 0;
  const signals: string[] = [];
  const spawned: Spawned = {
    started: Promise.resolve(7),
    exited: new Promise((resolve) => (exit = resolve)),
    write: () => {},
    end: () => {},
    signal: (s) => void signals.push(s),
    pause: () => void paused++,
    resume: () => {},
  };
  return { spawned, paused: () => paused, exit: (e) => exit(e), signals };
}

/** A `user` line as `claude` 2.1.353 prints a Read of a PDF: the base64 in the tool result and again in
 * `tool_use_result`. */
function pdfReadLine(bytes: number): Buffer {
  const data = Buffer.alloc(bytes, 0x51).toString("latin1");
  return Buffer.from(
    `${JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            tool_use_id: "toolu_read1",
            type: "tool_result",
            content: [
              { type: "text", text: "PDF file read: /work/big.pdf (13MB)" },
              { type: "document", source: { type: "base64", media_type: "application/pdf", data } },
            ],
          },
        ],
      },
      parent_tool_use_id: null,
      session_id: "7e039c3f-7697-45d8-a4ec-8e0059bd60ec",
      uuid: "390ffc38-a186-4233-803f-f8ef52588528",
      tool_use_result: { type: "pdf", file: { filePath: "/work/big.pdf", base64: data, originalSize: bytes } },
    })}\n`,
  );
}

test("a legal line of 36 MB, a Read of a PDF, reaches the SDK as a line of some hundred bytes, and the process is not ended", async () => {
  const fake = fakeSpawned();
  const proc = new GuestClaudeProcess(fake.spawned);
  const line = pdfReadLine(18_000_000);
  const done = '{"type":"result","subtype":"success"}\n';
  const read = collect(proc.stdout);
  for (const c of chunked(line, [64 * 1024])) proc.out(c);
  proc.out(Buffer.from(done));
  fake.exit({ code: 0, signal: null });
  const text = (await read).toString("utf8");
  assert.equal(proc.fault, undefined);
  assert.deepEqual(fake.signals, [], "the process was not ended");
  const [user, result, end] = text.split("\n");
  assert.equal(end, "");
  assert.equal(result + "\n", done);
  assert.ok(user!.length < 1000, `the SDK got a line of ${user!.length} bytes`);
  const message = JSON.parse(user!) as {
    message: { content: { content: { source?: { data: string } }[] }[] };
    tool_use_result: { file: { base64: string; filePath: string } };
  };
  assert.equal(message.message.content[0]!.content[1]!.source!.data, notKeptText(18_000_000));
  assert.equal(message.tool_use_result.file.base64, notKeptText(18_000_000));
  assert.equal(message.tool_use_result.file.filePath, "/work/big.pdf");
});

test("back pressure: a reader that does not take the bytes pauses the process, after the filter too", () => {
  const fake = fakeSpawned();
  const proc = new GuestClaudeProcess(fake.spawned);
  // No reader: the stream's buffer fills past its mark, and the process is paused.
  const line = Buffer.from(`${JSON.stringify({ type: "assistant", text: "t".repeat(64 * 1024) })}\n`);
  proc.out(line);
  assert.ok(fake.paused() > 0, "the process was paused");
  assert.equal(proc.fault, undefined);
  fake.exit({ code: 0, signal: null });
});

function collect(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    stream.on("data", (c: Buffer) => parts.push(c));
    stream.on("end", () => resolve(Buffer.concat(parts)));
    stream.on("error", reject);
  });
}
