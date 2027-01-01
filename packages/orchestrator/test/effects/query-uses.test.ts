// What a Query calls (the table of ADR-0090). Each row states one time if the definition only reads: `tsc` holds the types
// to it, and the test holds the check at load to it, so the two cannot disagree.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPromise, setup, type AnyActorLogic } from "xstate";
import { z } from "zod";
import { command } from "../../src/effects/command-effect.ts";
import { dispatch } from "../../src/effects/dispatch-effect.ts";
import type { HttpParts, McpParts } from "../../src/effects/effect.ts";
import { http } from "../../src/effects/http-effect.ts";
import { bearer, file, secret, startRequestOf } from "../../src/effects/http-parts.ts";
import { mcp, mcpStartOf } from "../../src/effects/mcp-effect.ts";
import { query, type EachReads, type NotARead } from "../../src/effects/query-effect.ts";
import { push } from "../../src/effects/sandbox-effect.ts";
import { script } from "../../src/effects/script-effect.ts";
import { open } from "../../src/turns/open.ts";

const output = z.object({ ok: z.boolean() });
const ok = async () => ({ ok: true });
const url = "https://example.com/api";

/** What the types say of a definition in `uses`. */
type Reads<L> = EachReads<{ a: L }>["a"] extends NotARead ? false : true;
type Row = { what: string; logic: AnyActorLogic; reads: boolean; why?: RegExp };
const reads = <L extends AnyActorLogic>(what: string, logic: L, itReads: Reads<L> & true): Row => ({
  what,
  logic,
  reads: itReads,
});
const writes = <L extends AnyActorLogic>(what: string, logic: L, why: RegExp, itReads: Reads<L> & false): Row => ({
  what,
  logic,
  reads: itReads,
  why,
});

const NOT_IDEMPOTENT = /not marked `idempotent: true`.*mark it/;
const NOT_READS = /only with `reads: true`.*write `reads: true` in its definition/;
const NEVER = /which a Query never makes/;
const KIND = /a Query makes only calls that read: an http or an mcp/;
const OPEN = /leaves its (url|server|tool|secret|server and tool) Open/;

const rows: Row[] = [
  reads("GET, idempotent", http({ method: "GET", url, idempotent: true }), true),
  reads("HEAD, idempotent", http({ method: "HEAD", url, idempotent: true }), true),
  writes("GET, not marked", http({ method: "GET", url }), NOT_IDEMPOTENT, false),
  writes("HEAD, not marked", http({ method: "HEAD", url }), NOT_IDEMPOTENT, false),
  reads("mcp.read, idempotent", mcp.read("notes", "file:///a", { idempotent: true }), true),
  reads("mcp.prompt, idempotent", mcp.prompt("notes", "p", { idempotent: true }), true),
  writes("mcp.read, not marked", mcp.read("notes", "file:///a"), NOT_IDEMPOTENT, false),
  writes("mcp.prompt, not marked", mcp.prompt("notes", "p"), NOT_IDEMPOTENT, false),
  reads("POST, reads", http({ method: "POST", url, reads: true }), true),
  reads("mcp.call, reads", mcp.call("tickets", "find", { reads: true }), true),
  writes("POST", http({ method: "POST", url }), NOT_READS, false),
  writes("POST, idempotent", http({ method: "POST", url, idempotent: true }), NOT_READS, false),
  writes("mcp.call", mcp.call("tickets", "close"), NOT_READS, false),
  writes("mcp.call, idempotent", mcp.call("tickets", "close", { idempotent: true }), NOT_READS, false),
  writes("PUT, idempotent", http({ method: "PUT", url, idempotent: true }), NEVER, false),
  writes("PATCH, idempotent", http({ method: "PATCH", url, idempotent: true }), NEVER, false),
  writes("DELETE, idempotent", http({ method: "DELETE", url, idempotent: true }), NEVER, false),
  writes("OPTIONS, idempotent", http({ method: "OPTIONS", url, idempotent: true }), NEVER, false),
  writes("OPTIONS, not marked", http({ method: "OPTIONS", url }), NEVER, false),
  writes(
    "POST with a file, idempotent",
    http({ method: "POST", url, body: file("a.tgz"), idempotent: true }),
    /a file as its body/,
    false,
  ),
  writes("push", push(), KIND, false),
  writes("dispatch", dispatch("intake"), KIND, false),
  writes("command", command(["npm", "view"]), KIND, false),
  writes("script", script(ok, { output, idempotent: true }), KIND, false),
  writes(
    "query",
    query(ok, { output, uses: { a: http({ method: "GET", url, idempotent: true }) } }),
    /a Query calls no other one/,
    false,
  ),
  writes("GET, an Open url", http({ method: "GET", url: open, idempotent: true }), OPEN, false),
  writes("POST, reads, an Open url", http({ method: "POST", url: open, reads: true }), OPEN, false),
  writes(
    "GET, an Open secret",
    http({ method: "GET", url, auth: bearer(secret(open)), idempotent: true }),
    OPEN,
    false,
  ),
  writes("mcp.call, reads, an Open server", mcp.call(open, "find", { reads: true }), OPEN, false),
  writes("mcp.call, reads, an Open tool", mcp.call("tickets", open, { reads: true }), OPEN, false),
  writes(
    "a promise",
    fromPromise(async () => 1),
    /is no Effect/,
    false,
  ),
  writes("a Machine", setup({}).createMachine({}), /is no Effect/, false),
];

for (const { what, logic, reads, why } of rows) {
  test(`uses: ${what} is ${reads ? "taken" : "refused"}`, () => {
    const make = () => query(ok, { output, uses: { a: logic } as never });
    if (reads) return void assert.doesNotThrow(make);
    assert.throws(make, (error: Error) => {
      assert.match(error.message, /^query\(\): `uses\.a` /);
      assert.match(error.message, why!);
      assert.match(error.message, /A write is a state of the Machine, also when it is safe to repeat \(ADR-0090\)$/);
      // `reads: true` is no way to make a write of a method that always writes, nor of another kind.
      assert.equal(/reads: true/.test(error.message), why === NOT_READS);
      return true;
    });
  });
}

test("the bound of a body in a Query is 4 MiB, and a definition states another one up to 16 MiB", () => {
  // The request that the Effector gets, made from the parts that the Query holds.
  const bound = (parts: HttpParts | McpParts) =>
    (parts.kind === "http" ? startRequestOf(parts, {}) : mcpStartOf(parts, {})).maxBody;
  const uses = {
    plain: http({ method: "GET", url, idempotent: true }),
    typed: http({ method: "GET", url, idempotent: true, output }),
    tool: mcp.call("tickets", "find", { reads: true }),
    more: http({ method: "GET", url, idempotent: true, maxBody: 16 << 20 }),
    less: http({ method: "GET", url, idempotent: true, maxBody: 1 << 10 }),
  };
  const { effect } = query(ok, { output, uses });
  assert.deepEqual(Object.fromEntries(Object.entries(effect.uses).map(([name, parts]) => [name, bound(parts)])), {
    plain: 4 << 20,
    typed: 4 << 20,
    tool: 4 << 20,
    more: 16 << 20,
    less: 1 << 10,
  });
  // The definition itself does not change: the same one in a state has the bound of a state.
  assert.ok(!("maxBody" in uses.plain.effect));
  assert.throws(() => http({ method: "GET", url, idempotent: true, maxBody: 17 << 20 }), /maxBody/);
});

test("a name in `uses` is one that the wire takes", () => {
  const a = http({ method: "GET", url, idempotent: true });
  for (const name of ["", "x".repeat(257)]) {
    assert.throws(() => query(ok, { output, uses: { [name]: a } }), /a name in `uses` has 1 to 256 characters/);
  }
  // JavaScript takes an object with a `then` for a promise, so a function that gives `calls` to an `await` would call it.
  assert.throws(() => query(ok, { output, uses: { then: a } }), /`uses\.then`: give the call another name/);
});
