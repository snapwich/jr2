// The `output` schema and the bound of an answer (ADR-0067): the definitions that `http` and `mcp` refuse, the default
// of `maxBody` that the place sets, and what the schema makes of an answer.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { EffectParts, HttpParts, McpParts } from "../../src/effects/effect.ts";
import type { HttpWireOutput } from "../../src/effects/effector-wire.ts";
import { http } from "../../src/effects/http-effect.ts";
import { file, httpAnswerOf, httpParts, startRequestOf } from "../../src/effects/http-parts.ts";
import { mcp, mcpStartOf } from "../../src/effects/mcp-effect.ts";
import { MAX_VALUE_BYTES, parseJson, parseText } from "../../src/effects/output-schema.ts";

const url = "https://api.example.com/items";
const Item = z.object({ id: z.number() });
const partsOf = (effect: { effect: EffectParts }) => effect.effect as HttpParts;
const mcpPartsOf = (effect: { effect: EffectParts }) => effect.effect as McpParts;

test("the place sets the default of maxBody: 64 KiB in a state, 1 MiB with an output schema; an author raises it to 16 MiB", () => {
  const httpBody = (extra: object) => startRequestOf(partsOf(http({ method: "GET", url, ...extra })), {}).maxBody;
  const mcpBody = (extra: object) => mcpStartOf(mcpPartsOf(mcp.call("notes", "find", extra)), {}).maxBody;
  for (const body of [httpBody, mcpBody]) {
    assert.equal(body({}), 65_536);
    assert.equal(body({ output: Item }), 1_048_576);
    assert.equal(body({ output: Item, maxBody: 10 }), 10);
    assert.equal(body({ maxBody: 16_777_216 }), 16_777_216);
    for (const maxBody of [0, -1, 1.5, 16_777_217, Number.NaN]) {
      assert.throws(
        () => body({ maxBody }),
        /\(\{ maxBody \}\): a positive number of bytes, at most 16777216 \(16 MiB\)$/,
      );
    }
  }
  assert.equal(partsOf(http({ method: "GET", url })).maxBody, undefined, "the definition does not set the default");
});

test("reads: true implies idempotent; it is refused where it says nothing", () => {
  const search = partsOf(http({ method: "POST", url, reads: true }));
  assert.deepEqual([search.reads, search.idempotent], [true, true]);
  const find = mcpPartsOf(mcp.call("notes", "find", { reads: true }));
  assert.deepEqual([find.reads, find.idempotent], [true, true]);
  const write = partsOf(http({ method: "POST", url, reads: false }));
  assert.deepEqual([write.reads, write.idempotent], [undefined, false]);
  for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
    assert.throws(
      () => http({ method, url, reads: true as never }),
      new RegExp(`http\\(\\{ method: "${method}", reads \\}\\): \`reads\` is for a POST that changes nothing`),
    );
  }
  assert.throws(
    () => http({ method: "POST", url, reads: true, idempotent: false }),
    /do not write `idempotent: false`/,
  );
  assert.throws(
    () => mcp.call("n", "t", { reads: true, idempotent: false }),
    /mcp\.call\(\{ reads \}\): .*do not write/,
  );
  assert.throws(
    () => mcp.read("n", "file:///a", { reads: true } as object),
    /mcp\.read\(\{ reads \}\): `reads` is for/,
  );
  assert.throws(() => mcp.prompt("n", "p", { reads: true } as object), /mcp\.prompt\(\{ reads \}\): `reads` is for/);
});

test("output is a zod schema, and a prompt takes none", () => {
  assert.throws(
    () => http({ method: "GET", url, output: {} as never }),
    /http\(\{ output \}\): `output` is a zod schema/,
  );
  assert.throws(() => mcp.call("n", "t", { output: null as never }), /mcp\.call\(\{ output \}\): `output` is a zod/);
  assert.throws(() => mcp.prompt("n", "p", { output: Item } as object), /a prompt takes no `output` schema/);
});

test("request gives query parameters, each a string; none is no key on the wire", () => {
  const parts = httpParts({ method: "GET", url });
  assert.deepEqual(startRequestOf(parts, { query: { q: "a b", page: "2" } }).query, { q: "a b", page: "2" });
  assert.ok(!("query" in startRequestOf(parts, { query: {} })));
  for (const query of [{ page: 2 }, { page: undefined }, ["a"], "a=1", 7, null]) {
    assert.throws(() => startRequestOf(parts, { query: query as never }), /a query that is not a record of strings/);
  }
});

test("file(path, { sha256 }): a key with no value is refused, and never read as no check", () => {
  assert.throws(() => file("a.tgz", { sha256: undefined }), /file\(path, \{ sha256 \}\): .* leave the key out/);
  assert.equal(file("a.tgz", { sha256: "x" }).file.sha256, "x");
  assert.ok(!("sha256" in file("a.tgz").file));
  // A body written with no file() has the same rule.
  for (const sha256 of [undefined, null, 7]) {
    assert.throws(
      () => http({ method: "PUT", url, body: { file: { path: "a.tgz", sha256: sha256 as never } } }),
      /file\(path, \{ sha256 \}\): .* leave the key out/,
    );
  }
});

// --- What the schema makes of an answer ----------------------------------------------------------

const response = (status: number, body?: string, extra: object = {}): HttpWireOutput => ({
  outcome: "response",
  status,
  headers: { "x-id": "1" },
  contentType: "application/json",
  size: 9,
  ...(body === undefined ? {} : { body }),
  ...extra,
});
const read = (output: HttpWireOutput, schema: z.ZodType | undefined = Item) =>
  httpAnswerOf(schema, httpParts({ method: "GET", url, output: schema }), output) as Record<string, unknown>;

test("a good http answer has value and no body, and keeps the rest", () => {
  const { body: _body, ...rest } = response(201, "") as Record<string, unknown>;
  assert.deepEqual(read(response(201, '{"id":1,"more":2}', { sha256: "a".repeat(64) })), {
    ...rest,
    sha256: "a".repeat(64),
    value: { id: 1 },
  });
});

test("an answer that the schema refuses, that is not JSON or that was cut is invalid, and keeps the status and not the body", () => {
  const cases: Array<[HttpWireOutput, RegExp]> = [
    [response(200, '{"id":"1"}'), /^the output schema refused the body — id: .*expected number/],
    [response(200, "<html>"), /^the body is not JSON: /],
    [response(204, ""), /^the body is not JSON: /],
    [response(200), /^the body is not text \(content type "application\/json", 9 bytes\)$/],
    // What came parses, and it is not the whole answer.
    [response(299, '{"id":1}', { truncated: true }), /^the body was cut: .*maxBody \(1048576 bytes\)/],
  ];
  for (const [output, reason] of cases) {
    const { status, headers } = output as { status: number; headers: object };
    const invalid = read(output);
    assert.match(invalid.reason as string, reason);
    assert.deepEqual(
      { ...invalid, reason: "" },
      { outcome: "invalid", status, headers, contentType: "application/json", size: 9, reason: "" },
    );
  }
});

test("a status that is not 200 to 299 stays response with its body, and so does each output with no schema", () => {
  for (const output of [
    response(199, "{}"),
    response(300, "{}"),
    response(404, '{"id":1}', { truncated: true }),
    { outcome: "unknown", reason: "lost" } as const,
  ]) {
    assert.deepEqual(read(output), output);
  }
  const raw = response(200, "{}");
  assert.deepEqual(httpAnswerOf(undefined, httpParts({ method: "GET", url }), raw), raw);
});

test("the value is plain JSON of at most 1 MiB, and a schema that throws is a reason: the call went out", () => {
  const reason = (schema: z.ZodType, json: unknown = "x"): string =>
    (parseJson(schema, "the body", json) as { reason: string }).reason;
  const to = (value: unknown) => z.any().transform(() => value);
  assert.equal(reason(to(new Date(0))), "the output schema gave a value that is not plain JSON: (root) is a Date");
  assert.match(reason(to({ a: [1, 2n] })), /a\.1 is bigint$/);
  assert.match(reason(to({ a: Number.NaN })), /a is NaN$/);
  assert.match(reason(to(undefined)), /\(root\) is undefined$/);
  assert.deepEqual(parseJson(to({ a: undefined }), "x", 1), { value: { a: undefined } });
  const throws = z.any().transform(() => {
    throw new Error("boom");
  });
  assert.equal(reason(throws), "the output schema did not read the body: boom");
  assert.match(reason(z.string().refine(async () => true)), /did not read the body: /);
  const long = "x".repeat(MAX_VALUE_BYTES - 2);
  assert.deepEqual(parseJson(z.string(), "x", long), { value: long });
  assert.match(reason(z.string(), `${long}y`), /^the value is 1048577 bytes as JSON, and a value has at most 1048576$/);
  // The reason stays in the ledger for the life of the run.
  const many = z.array(z.number());
  assert.ok(reason(many, Array(50_000).fill("x")).length < 1200);
  assert.ok((parseText(many, "x", "[".repeat(100_000)) as { reason: string }).reason.length < 1200);
});
