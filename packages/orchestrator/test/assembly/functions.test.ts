// The Scripts and the Queries of a loaded Workflow (ADR-0090): the refusals of the walk, through the publish door too, and
// what a person sees of each one before a run.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AnyStateMachine } from "xstate";
import { z } from "zod";
import { assemblyRefusals } from "../../src/assembly/assembly-checks.ts";
import { functionRefusals, functionViews } from "../../src/assembly/functions.ts";
import { customize } from "../../src/authoring/customize.ts";
import { gate } from "../../src/authoring/gate.ts";
import { openBody } from "../../src/chart/open-body-actor.ts";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { pool, source } from "../../src/authoring/pool.ts";
import { workspace } from "../../src/authoring/workspace.ts";
import type { JR2Config } from "../../src/config/config.ts";
import { http } from "../../src/effects/http-effect.ts";
import { bearer, secret, text } from "../../src/effects/http-parts.ts";
import { mcp } from "../../src/effects/mcp-effect.ts";
import { query } from "../../src/effects/query-effect.ts";
import { script } from "../../src/effects/script-effect.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { open } from "../../src/turns/open.ts";

const output = z.object({ ok: z.boolean() });
const ok = async () => ({ ok: true });
const verify = script(ok, { output });
const pinned = script(ok, { output, pin: true, idempotent: true, timeout: "5m" });
const runs = http({ method: "GET", url: "https://api.github.com/runs", auth: bearer(secret("gh")), idempotent: true });
const go = defineEvent({ name: "go", input: z.object({}) });
const APP = { app: "https://github.com/you/app.git" };

const holds = (id: string, actors: Record<string, unknown>): AnyStateMachine =>
  jr2Setup({ actors: actors as never }).createMachine({
    id,
    on: { "workspace.lost": {} },
  } as never) as unknown as AnyStateMachine;
const box = (id: string, actors: Record<string, unknown>, options: object = {}): AnyStateMachine =>
  workspace(holds(id, actors) as never, options as never) as unknown as AnyStateMachine;
const refusals = (machine: AnyStateMachine) => functionRefusals([{ name: "w", machine }]);

test("a Script that no Workspace encloses is refused, at each route that has none, and a Query needs none", async () => {
  const ci = query(ok, { output, uses: { runs } });
  assert.deepEqual(refusals(holds("m", { ci })), []);
  assert.deepEqual(refusals(box("m", { verify, ci })), []);
  const lines = refusals(holds("m", { verify }));
  assert.equal(lines.length, 1);
  assert.match(
    lines[0]!,
    /^workflow "w": script "verify" is in no Workspace, .* body of a workspace\(\); .* is a Query/,
  );

  // One Machine in a Workspace and beside it: only the route with no Workspace is a fault.
  const child = holds("child", { verify });
  const both = holds("root", { inside: workspace(child as never, {}), beside: child });
  assert.match(refusals(both).join("\n"), /^workflow "w": script "verify" → "beside" is in no Workspace[^\n]*$/);
  // A Machine inside the body is in the Workspace of the body.
  assert.deepEqual(refusals(box("body", { child })), []);

  const door = await assemblyRefusals({
    config: undefined,
    workflows: [{ name: "w", machine: holds("m", { verify }) }],
  });
  assert.deepEqual(door, lines);
});

test("a Script that a Machine lends to a Chart needs the Workspace too", () => {
  const lends = {
    verify,
    chart: openBody({
      lends: { effects: ["verify"] },
      allows: { models: [], workspace: [] },
      ceilings: { turns: 1, wallClock: "1m", transitions: 10, fanOut: 1, size: 1000 },
    }),
  };
  assert.match(refusals(holds("m", lends)).join("\n"), /script "verify" is in no Workspace/);
  assert.deepEqual(refusals(box("m", lends)), []);
});

test("a pinned Script needs a Repo Slot: refused in a Workspace with none, and one that is not pinned works in /work", () => {
  assert.deepEqual(refusals(box("m", { verify })), []);
  const lines = refusals(box("m", { pinned }));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /script "pinned" runs in a Workspace that has no Repo Slot: a Script with `pin: true` runs/);
  assert.deepEqual(refusals(box("m", { pinned }, { repos: APP })), []);
  const opened = workspace(holds("m", { pinned }) as never, { repos: { app: open } });
  assert.deepEqual(refusals(customize(opened, { repos: APP } as never) as unknown as AnyStateMachine), []);
});

test("a Script or a Query with no address is refused with the line of the walk of the addresses", async () => {
  const machine = holds("m", {});
  const inline = machine.provide({}) as AnyStateMachine;
  (inline.root.config as { invoke?: unknown }).invoke = { src: query(ok, { output, uses: { runs } }) };
  assert.match(
    refusals(inline).join("\n"),
    /^workflow "w": machine "m": state "m" invokes a Query with no key of actors, so the function has no address/,
  );
});

test("a call of a Query that names a secret or an MCP server that the config does not have is refused, wherever the Query is", async () => {
  const none = mcp.read("nowhere", "file:///a", { idempotent: true });
  const local = mcp.call("local", "find", { reads: true });
  const asked = mcp.call("tickets", "find", { reads: true });
  const reads = (uses: object) => query(ok, { output, uses: uses as { runs: typeof runs } });
  const looks = (uses: object) => {
    const review = gate({
      delivers: [go],
      look: { read: reads(uses), input: () => undefined, until: () => undefined },
    });
    return jr2Setup({ events: [go], actors: { review } }).createMachine({
      id: "m",
      initial: "a",
      states: { a: { invoke: { src: "review" }, on: { go: "b" } }, b: { type: "final" } },
    });
  };
  const list = (uses: object) =>
    pool(jr2Setup({}).createMachine({ id: "one", initial: "done", states: { done: { type: "final" } } }), {
      id: "p",
      source: source({ read: reads(uses), items: () => [{ id: "a" }] }),
      itemId: ({ id }) => id,
    }) as unknown as AnyStateMachine;
  const door = (machine: AnyStateMachine) =>
    assemblyRefusals({
      config: {
        secrets: [],
        mcp: {
          local: { command: "notes" },
          tickets: { url: "https://mcp.example.com/tickets", secret: "tickets-token" },
        },
      } as unknown as JR2Config,
      workflows: [{ name: "w", machine }],
    });
  const places: [string, (uses: object) => AnyStateMachine][] = [
    ["ci", (uses) => holds("m", { ci: reads(uses) })],
    ["ci", (uses) => box("m", { ci: reads(uses) })],
    ["review.look", (uses) => looks(uses) as unknown as AnyStateMachine],
    ["read", list],
  ];
  for (const [slot, machine] of places) {
    const [held, ...more] = await door(machine({ runs }));
    assert.match(held!, new RegExp(`the http Effect "${slot}\\.runs" names secret\\("gh"\\), which the`));
    assert.deepEqual(more, []);
    const servers = await door(machine({ none, local }));
    assert.equal(servers.length, 2);
    assert.match(servers[0]!, new RegExp(`the mcp Effect "${slot}\\.none"[^:]* names the MCP server "nowhere", which`));
    assert.match(servers[1]!, new RegExp(`the mcp Effect "${slot}\\.local"[^:]* names the stdio MCP server "local"`));
    const [token] = await door(machine({ asked }));
    assert.match(token!, new RegExp(`"${slot}\\.asked" calls the MCP server "tickets", whose secret "tickets-token"`));
  }
});

test("a Script that names no Worktree is refused by a Workspace with Repo Slots", () => {
  const body = (input?: object) =>
    jr2Setup({ actors: { verify } }).createMachine({
      id: "m",
      on: { "workspace.lost": {} },
      initial: "a",
      states: { a: { invoke: { src: "verify", ...(input ? { input } : {}) } } },
    } as never);
  assert.throws(() => workspace(body() as never, { repos: APP }), /"verify" names no `worktree`/);
  assert.throws(() => workspace(body({}) as never, { repos: APP }), /"verify" names no `worktree`/);
  assert.doesNotThrow(() => workspace(body({ worktree: "/work/app/fix" }) as never, { repos: APP }));
  assert.doesNotThrow(() => workspace(body() as never, {}));
});

test("what a person sees of each Script and each Query before a run", () => {
  const search = http({
    method: "POST",
    url: "https://api.github.com/graphql",
    auth: bearer(secret("gh")),
    reads: true,
  });
  const local = http({ method: "HEAD", url: text`http://cache.internal:8080/${secret("hook")}`, idempotent: true });
  const find = mcp.call("tickets", "find", { reads: true });
  const page = mcp.read("nowhere", "file:///a", { idempotent: true });
  const ci = query(ok, { output, uses: { runs, search, local, find, page }, maxCalls: 9, timeout: "2m" });
  const review = gate({
    delivers: [go],
    look: { read: query(ok, { output, uses: { runs } }), input: () => undefined, until: () => undefined },
  });
  const actors = {
    release: workspace(holds("body", { pinned }) as never, { repos: APP } as never),
    notes: workspace(holds("notes", { verify }) as never, {}),
    ci,
    review,
  };
  const root = jr2Setup({ events: [go], actors }).createMachine({
    id: "root",
    initial: "a",
    states: { a: { invoke: { src: "review" }, on: { go: "b" } }, b: { type: "final" } },
  }) as unknown as AnyStateMachine;
  const config = {
    mcp: { tickets: { url: "https://mcp.example.com/tickets", secret: "tickets-token" } },
  } as unknown as JR2Config;
  const views = functionViews([{ name: "w", machine: root }], config);
  const at = { workflow: "w" };
  const TOKEN = "give it a token that can only read";
  assert.deepEqual(views, [
    {
      ...at,
      kind: "script",
      slot: "pinned",
      path: ["release"],
      workspace: { path: ["release"], noSlot: false },
      pin: true,
      idempotent: true,
      timeoutMs: 300_000,
    },
    {
      ...at,
      kind: "script",
      slot: "verify",
      path: ["notes"],
      workspace: { path: ["notes"], noSlot: true },
      pin: false,
      idempotent: false,
      timeoutMs: 3_600_000,
    },
    {
      ...at,
      kind: "query",
      slot: "ci",
      path: [],
      timeoutMs: 120_000,
      maxCalls: 9,
      hosts: ["api.github.com", "cache.internal:8080", "mcp.example.com"],
      methods: ["GET", "POST", "HEAD"],
      secrets: ["gh", "hook", "tickets-token"],
      calls: [
        { name: "runs", kind: "http", method: "GET", host: "api.github.com", secrets: ["gh"] },
        {
          name: "search",
          kind: "http",
          method: "POST",
          host: "api.github.com",
          secrets: ["gh"],
          reads: `the function chooses the body of this POST: ${TOKEN}`,
        },
        { name: "local", kind: "http", method: "HEAD", host: "cache.internal:8080", secrets: ["hook"] },
        {
          name: "find",
          kind: "mcp",
          op: "call",
          server: "tickets",
          tool: "find",
          host: "mcp.example.com",
          secrets: ["tickets-token"],
          reads: `the function chooses the arguments of this tool: ${TOKEN}`,
        },
        { name: "page", kind: "mcp", op: "read", server: "nowhere", secrets: [] },
      ],
    },
    {
      ...at,
      kind: "query",
      slot: "review.look",
      path: [],
      timeoutMs: 600_000,
      maxCalls: 1000,
      hosts: ["api.github.com"],
      methods: ["GET"],
      secrets: ["gh"],
      calls: [{ name: "runs", kind: "http", method: "GET", host: "api.github.com", secrets: ["gh"] }],
    },
  ]);
});
