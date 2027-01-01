// The calls of a Query (ADR-0090): what the Orchestrator does for each name and input that the pod of the function sends. The
// pod is hostile, and the Instance Effector accepts each pair of host and secret of the Instance, so the Orchestrator is the
// only guard. The `query()`, the run host, the store, the entry, the runner, the TLS and the client of the Effector are the
// real ones. The pod is that of `_function-pod.ts`, which sends what a test says, and the Effector is the suite's fake.
// The real program of the pod with the real Effector is in test/function/query-and-effector.test.ts.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { assign, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { jr2Setup } from "../../src/authoring/setup.ts";
import type { EffectRow } from "../../src/effects/effect.ts";
import { MAX_START_BYTES, type EffectorTransport, type StartRequest } from "../../src/effects/effector-wire.ts";
import { encodeFrame, MAX_INPUT_BYTES } from "../../src/effects/function-wire.ts";
import { http } from "../../src/effects/http-effect.ts";
import { bearer, secret } from "../../src/effects/http-parts.ts";
import { mcp } from "../../src/effects/mcp-effect.ts";
import { query, type Uses } from "../../src/effects/query-effect.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { FakeEffector } from "../_effector.ts";
import { waitFor } from "../_fixtures.ts";
import { functionRig } from "../_function-host.ts";
import type { PodFunction, PodOptions } from "../_function-pod.ts";

const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const leave = defineEvent({ name: "leave", input: z.object({}) });
type Ctx = { result?: any; fault?: string };

const runs = http({
  method: "GET",
  url: "https://api.example.com/runs",
  auth: bearer(secret("ci-read")),
  headers: { accept: "application/json" },
  idempotent: true,
  input: z.object({ page: z.number() }),
  request: ({ page }) => ({ query: { page: String(page) } }),
  output: z.object({ ids: z.array(z.number()) }),
});
const tickets = http({
  method: "GET",
  url: "https://tickets.example.com",
  auth: bearer(secret("tickets")),
  idempotent: true,
});

/** A Machine with this Query and with another one, whose calls are not those of the first. */
function machineOf(uses: Uses, bounds: { maxCalls?: number; timeout?: `${number}s` } = {}): AnyStateMachine {
  const options = { output: z.any(), ...bounds };
  return jr2Setup({
    types: {} as { context: Ctx },
    events: [leave],
    actors: {
      reading: query(never, { ...options, uses: uses as never }),
      other: query(never, { output: z.any(), uses: { tickets } }),
    },
  }).createMachine({
    id: "w",
    context: {},
    initial: "running",
    states: {
      running: {
        invoke: [
          {
            src: "reading",
            onDone: { target: "done", actions: assign({ result: ({ event }: any) => event.output }) },
            onError: { target: "done", actions: assign({ fault: ({ event }: any) => event.error.message }) },
          },
          { src: "gate", id: "leave" },
        ],
        on: { leave: "left" },
      },
      done: {},
      left: {},
    },
  } as never) as unknown as AnyStateMachine;
}

/** The transport of the fake Effector, which settles each start at once with `reply`. */
const settling = (fake: FakeEffector, reply: (req: StartRequest) => object | undefined): EffectorTransport => ({
  ...fake.transport,
  send: async (address, method, path, headers, body, signal) => {
    const answer = await fake.transport.send(address, method, path, headers, body, signal);
    const output = method === "POST" ? reply(JSON.parse(body)) : undefined;
    if (output !== undefined) fake.settle(output as never, decodeURIComponent(path.replace("/effects/", "")));
    return answer;
  },
});

const page = (body: unknown = { ids: [1] }) => ({
  outcome: "response",
  status: 200,
  headers: { etag: "x" },
  contentType: "application/json",
  size: 11,
  body: JSON.stringify(body),
});

type Given = {
  fn: (f: PodFunction) => Promise<unknown>;
  uses?: Uses;
  maxCalls?: number;
  timeout?: `${number}s`;
  reply?: (req: StartRequest) => object | undefined;
  options?: (n: number) => PodOptions;
};
async function rigOf(t: TestContext, { fn, uses = { runs }, maxCalls, timeout, reply, options }: Given) {
  const fake = new FakeEffector();
  const transport = reply === undefined ? fake.transport : settling(fake, reply);
  const bounds = { ...(maxCalls === undefined ? {} : { maxCalls }), ...(timeout === undefined ? {} : { timeout }) };
  const rig = await functionRig(t, machineOf(uses, bounds), options ?? (() => ({ fn })), undefined, {
    effector: () => ({ placement: "instance", service: "effector:8444", transport }),
  });
  return { ...rig, fake };
}
type Rig = Awaited<ReturnType<typeof rigOf>>;
type Booted = ReturnType<Rig["boot"]>;
const doneOf = async ({ host }: Pick<Booted, "host">, runId: string): Promise<Ctx> => {
  await waitFor(() => host.status(runId)?.value === "done");
  return host.status(runId)!.context as Ctx;
};
/** Run the Query of one pod to its outcome. */
async function outcomeOf(t: TestContext, given: Given) {
  const rig = await rigOf(t, given);
  const booted = rig.boot();
  const runId = await booted.start();
  return { ...rig, ...booted, runId, ...(await doneOf(booted, runId)) };
}
const rowsOf = async (rig: Rig, runId: string): Promise<Record<string, EffectRow>> =>
  ((await rig.store.load(runId))!.snapshot as { effects?: Record<string, EffectRow> }).effects ?? {};

/** Ask for a call, and give what came back: the output of the Effect, or the reason of a refusal. */
const call = async (f: PodFunction, name: string, input?: unknown): Promise<any> => {
  const raw = typeof input === "string" ? input : input === undefined ? "" : JSON.stringify(input);
  const { head, body } = await f.ask({ call: "effect", name }, raw);
  return head.frame === "refused" ? { refused: head.reason } : JSON.parse(Buffer.from(body).toString());
};

/** The id of a call on the Effector without the hash of what was asked. */
const callOf = (id: string): string => id.replace(/\.[0-9a-f]{16}$/, "");

test("a call: the Orchestrator makes the request from its own definition, and the pod gets the output of the Effector unchanged", async (t) => {
  const search = mcp.call("tracker", "search", { input: z.object({ text: z.string() }), reads: true, maxBody: 9_000 });
  const large = http({ method: "GET", url: "https://api.example.com/log", idempotent: true, maxBody: 16 << 20 });
  const returned = { outcome: "returned", isError: false, text: "none", structured: { ids: [] } };
  const got = await outcomeOf(t, {
    uses: { runs, search, large },
    reply: (req) => (req.kind === "mcp" ? returned : page({ wrong: "the schema of the pod reads this" })),
    fn: async (f) => [
      await call(f, "runs", { page: 2 }),
      await call(f, "search", { text: "a" }),
      await call(f, "large"),
    ],
  });
  const answer = page({ wrong: "the schema of the pod reads this" });
  assert.deepEqual(got.result, { outcome: "returned", value: [answer, returned, answer] });
  assert.deepEqual(got.fake.starts[0]!.req, {
    kind: "http",
    method: "GET",
    url: [{ text: "https://api.example.com/runs" }],
    query: { page: "2" },
    headers: { accept: [{ text: "application/json" }] },
    auth: { bearer: { secret: "ci-read" } },
    timeoutMs: 30_000,
    maxBody: 4 << 20,
  });
  assert.deepEqual(got.fake.starts[1]!.req, {
    kind: "mcp",
    mcp: { server: "tracker", call: { tool: "search", arguments: { text: "a" } } },
    maxBody: 9_000,
  });
  assert.equal((got.fake.starts[2]!.req as { maxBody: number }).maxBody, 16 << 20);
  // The Query has the one row, and a call has none.
  const rows = Object.entries(await rowsOf(got, got.runId));
  assert.deepEqual(
    rows.map(([, row]) => [row.state, row.kind]),
    [["settled", "query"]],
  );
  assert.deepEqual(
    got.fake.starts.map((s) => callOf(s.id)),
    [1, 2, 3].map((n) => `${rows[0]![0]}.call-${n}`),
  );
});

test("a name that `uses` of this Query does not have makes no call: that of another Query, and one that each object has", async (t) => {
  const names = ["tickets", "constructor", "__proto__", "prototype", "toString", "hasOwnProperty", "Runs", "runs "];
  const got = await outcomeOf(t, {
    reply: () => page(),
    fn: async (f) => {
      const said = [];
      for (const name of names) said.push((await call(f, name, { page: 1 })).refused);
      return said;
    },
  });
  assert.deepEqual(
    got.result.value,
    names.map((name) => `\`uses\` of this Query has no call ${JSON.stringify(name)}`),
  );
  assert.equal(got.fake.calls.length, 0);
});

test("an input that the definition does not take makes no call, and nothing of the input but what the definition reads goes out", async (t) => {
  const deep = `${"[".repeat(70)}${"]".repeat(70)}`;
  const strange = http({
    method: "GET",
    url: "https://api.example.com",
    idempotent: true,
    request: (() => ({ json: 1n })) as never,
  });
  const picky = http({
    method: "GET",
    url: "https://api.example.com",
    idempotent: true,
    request: ((input: { a: { b: string } }) => ({ path: [input.a.b] })) as never,
  });
  const got = await outcomeOf(t, {
    uses: { runs, strange, picky },
    reply: () => page(),
    fn: async (f) => [
      await call(f, "runs", { page: "1" }),
      await call(f, "runs"),
      await call(f, "runs", '{"page":1,"__proto__":{"polluted":true}}'),
      await call(f, "runs", '{"page":1,"more":{"constructor":{"prototype":1}}}'),
      await call(f, "runs", "{page:1}"),
      await call(f, "picky", deep),
      await call(f, "picky", "null"),
      await call(f, "strange"),
    ],
  });
  const said = (got.result.value as { refused: string }[]).map((s) => s.refused);
  assert.match(said[0]!, /^http "runs": its input does not match .* page: /);
  assert.match(said[1]!, /^http "runs": its input does not match/);
  assert.match(said[2]!, /no plain JSON: the value has the key __proto__/);
  assert.match(said[3]!, /no plain JSON: the value has the key constructor/);
  assert.match(said[4]!, /no plain JSON: the text is not JSON/);
  assert.match(said[5]!, /no plain JSON: the value is more than 64 deep/);
  assert.match(said[6]!, /^Cannot read properties of null/);
  assert.match(said[7]!, /BigInt/);
  assert.equal(got.fake.calls.length, 0);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);

  // A pod that names a url, a method, a header and a secret in its input: the definition reads `page` and nothing else.
  const more = { url: "https://evil.example.com", method: "DELETE", auth: { bearer: { secret: "tickets" } } };
  const smuggled = await outcomeOf(t, {
    reply: () => page(),
    fn: (f) => call(f, "runs", { page: 1, headers: { "x-a": "b" }, path: ["../admin"], ...more }),
  });
  const req = smuggled.fake.starts[0]!.req as Extract<StartRequest, { kind: "http" }>;
  assert.deepEqual(
    [req.method, req.url, req.path, req.query, req.auth, Object.keys(req.headers!)],
    [
      "GET",
      [{ text: "https://api.example.com/runs" }],
      undefined,
      { page: "1" },
      { bearer: { secret: "ci-read" } },
      ["accept"],
    ],
  );
});

test("a request that is larger than what an Effector reads is `refused` as in a state, and nothing is sent", async (t) => {
  const post = http({
    method: "POST",
    url: "https://api.example.com/search",
    reads: true,
    input: z.object({ text: z.string() }),
    request: ({ text }) => ({ text: text.repeat(MAX_START_BYTES) }),
  });
  const got = await outcomeOf(t, { uses: { post }, reply: () => page(), fn: (f) => call(f, "post", { text: "a" }) });
  assert.equal(got.result.value.outcome, "refused");
  assert.match(got.result.value.reason, /over the 4194304 bytes an Effector reads; nothing was sent/);
  assert.equal(got.fake.calls.length, 0);
});

test("a pod that passes a bound of the wire ends its Query: an input above 1 MiB, and a ninth call at one time", async (t) => {
  const large = await outcomeOf(t, {
    reply: () => page(),
    fn: async (f) => {
      const head = Buffer.from(JSON.stringify({ frame: "request", request: 1, ask: { call: "effect", name: "runs" } }));
      const lengths = Buffer.alloc(8);
      lengths.writeUInt32BE(head.length, 0);
      lengths.writeUInt32BE(MAX_INPUT_BYTES + 1, 4);
      f.raw(Buffer.concat([lengths, head]));
      await new Promise(() => {});
    },
  });
  assert.equal(large.result.outcome, "unknown");
  assert.match(large.result.reason, /the body of a `request` frame has 1048577 bytes, and its bound is 1048576/);
  assert.equal(large.fake.calls.length, 0);

  const ninth = await outcomeOf(t, {
    fn: (f) => Promise.all(Array.from({ length: 9 }, () => call(f, "runs", { page: 1 }))),
  });
  assert.equal(ninth.result.outcome, "unknown");
  assert.match(ninth.result.reason, /more than 8 requests are in flight/);
  assert.ok(ninth.fake.starts.length <= 8);
  assert.equal(ninth.written().length, 1, "a pod that breaks a rule gets no other run");
});

test("call 1001 of a Query is refused, and `maxCalls` raises the bound", { timeout: 60_000 }, async (t) => {
  const many = async (f: PodFunction): Promise<string[]> => {
    const said: string[] = [];
    const worker = async (count: number): Promise<void> => {
      for (let n = 0; n < count; n++) {
        const got = await call(f, "runs", { page: 1 });
        if (got.refused !== undefined) said.push(got.refused);
      }
    };
    await Promise.all([worker(251), ...Array.from({ length: 3 }, () => worker(250))]);
    return said;
  };
  const got = await outcomeOf(t, { reply: () => page(), fn: many });
  assert.deepEqual(got.result.value, ["the Query made more than 1000 calls (maxCalls, ADR-0090)"]);
  assert.equal(got.fake.starts.length, 1000);
  const raised = await outcomeOf(t, { reply: () => page(), fn: many, maxCalls: 1001 });
  assert.deepEqual([raised.result.value, raised.fake.starts.length], [[], 1001]);
});

test("the bodies in flight of one Query have 32 MiB together: a third call of 16 MiB waits for one of two", async (t) => {
  const large = http({ method: "GET", url: "https://api.example.com/log", idempotent: true, maxBody: 16 << 20 });
  const rig = await rigOf(t, {
    uses: { large },
    fn: (f) => Promise.all([1, 2, 3].map(async () => (await call(f, "large")).status)),
  });
  const booted = rig.boot();
  const runId = await booted.start();
  await waitFor(() => rig.fake.starts.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(rig.fake.starts.length, 2);
  rig.fake.settle(page() as never, rig.fake.starts[0]!.id);
  await waitFor(() => rig.fake.starts.length === 3);
  for (const { id } of rig.fake.starts) rig.fake.settle(page() as never, id);
  assert.deepEqual((await doneOf(booted, runId)).result.value, [200, 200, 200]);
});

test("jr2 tries no call again: a call that the Effector lost is `unknown`, and a next call of the function is a new one", async (t) => {
  const rig = await rigOf(t, {
    fn: async (f) => [await call(f, "runs", { page: 1 }), await call(f, "runs", { page: 1 })],
  });
  // The answer to the start is lost: the call is looked for, and followed.
  rig.fake.loseNextAnswer = true;
  const booted = rig.boot();
  const runId = await booted.start();
  await waitFor(() => rig.fake.starts.length === 1);
  rig.fake.restart("effector-a");
  await waitFor(() => rig.fake.starts.length === 2);
  rig.fake.settle(page() as never);
  const [lost, next] = (await doneOf(booted, runId)).result.value;
  assert.equal(lost.outcome, "unknown");
  assert.match(lost.reason, /not sent again/);
  assert.deepEqual(next, page());
  assert.equal(rig.fake.starts.length, 2);
  assert.notEqual(rig.fake.starts[0]!.id, rig.fake.starts[1]!.id);
});

test("a fault of the Effector is a failure of the call, and the function goes on", async (t) => {
  const forged = await rigOf(t, { fn: (f) => call(f, "runs", { page: 1 }) });
  Object.assign(forged.fake, { impostor: true });
  const one = forged.boot();
  const { result } = await doneOf(one, await one.start());
  assert.equal(result.value.outcome, "unknown");
  assert.match(result.value.reason, /did not prove the Effector's key/);

  const malformed = await rigOf(t, { fn: (f) => call(f, "runs", { page: 1 }) });
  malformed.fake.malformed = true;
  const two = malformed.boot();
  assert.equal((await doneOf(two, await two.start())).result.value.outcome, "unknown");

  // The Effector does not hold the secret: it answers a start with 400.
  const rig = await rigOf(t, { fn: (f) => call(f, "runs", { page: 1 }) });
  rig.fake.transport.send = async () => ({
    status: 400,
    headers: {},
    body: JSON.stringify({ error: "the request names secret ci-read, which this Effector does not hold" }),
  });
  const three = rig.boot();
  const refused = (await doneOf(three, await three.start())).result.value;
  assert.equal(refused.outcome, "refused");
  assert.match(refused.reason, /names secret ci-read, which this Effector does not hold/);
  assert.equal(rig.written().length, 1);
});

test("a lost pod: the whole function runs again in a new pod, and an answer to a call of the first run goes to nobody", async (t) => {
  const rig = await rigOf(t, { fn: async (f) => (await call(f, "runs", { page: 7 })).body });
  const booted = rig.boot();
  const runId = await booted.start();
  await waitFor(() => rig.fake.starts.length === 1);
  rig.operator!.lose(rig.written()[0]!);
  await waitFor(() => rig.fake.starts.length === 2);
  const [first, second] = rig.fake.starts;
  const [effect] = Object.keys(await rowsOf(rig, runId));
  assert.deepEqual(
    [first, second].map((s) => callOf(s!.id)),
    [`${effect}.call-1`, `${effect}.2.call-1`],
  );
  rig.fake.settle(page("the first run") as never, first!.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(booted.host.status(runId)!.value, "running");
  rig.fake.settle(page("the second run") as never, second!.id);
  assert.deepEqual((await doneOf(booted, runId)).result, { outcome: "returned", value: '"the second run"' });
  assert.equal(rig.written().length, 2);
});

test("a restart of the Orchestrator: a call that the Effector still holds is followed, and one that it holds no more is made", async (t) => {
  for (const forgets of [false, true]) {
    const rig = await rigOf(t, { fn: async (f) => (await call(f, "runs", { page: 1 })).status });
    const first = rig.boot();
    const runId = await first.start();
    await waitFor(() => rig.fake.starts.length === 1);
    first.functions.stop();
    await first.host.stop(runId);
    if (forgets) rig.fake.restart("effector-a");
    const next = rig.boot();
    await next.host.restore();
    if (forgets) await waitFor(() => rig.fake.starts.length === 2);
    rig.fake.settle(page() as never);
    assert.deepEqual((await doneOf(next, runId)).result, { outcome: "returned", value: 200 });
    assert.equal(rig.fake.starts.length, forgets ? 2 : 1);
    assert.equal(new Set(rig.fake.starts.map((s) => s.id)).size, 1);
  }
});

test("the Effector drops the outcome of a call when the Orchestrator has it, and a call that is in flight at the end of the Query when it settled", async (t) => {
  const rig = await rigOf(t, {
    fn: async (f) => {
      const { status } = await call(f, "runs", { page: 1 });
      void call(f, "runs", { page: 2 });
      await waitFor(() => rig.fake.starts.length === 2);
      return status;
    },
  });
  const booted = rig.boot();
  const runId = await booted.start();
  await waitFor(() => rig.fake.starts.length === 1);
  const [first] = rig.fake.starts;
  rig.fake.settle(page() as never, first!.id);
  assert.equal((await doneOf(booted, runId)).result.value, 200);
  assert.deepEqual(rig.fake.dropped, [first!.id]);
  const second = rig.fake.starts[1]!;
  rig.fake.settle(page() as never, second.id);
  await waitFor(() => rig.fake.dropped.length === 2);
  assert.equal(rig.fake.dropped[1], second.id);
});

test("a pod that asks an answered number again makes the call again: the Effector holds no outcome of it, and none of another call reaches it", async (t) => {
  const large = http({ method: "GET", url: "https://api.example.com/log", idempotent: true, maxBody: 16 << 20 });
  const small = http({
    method: "GET",
    url: "https://tickets.example.com",
    idempotent: true,
    maxBody: 1024,
    input: z.object({ page: z.number() }),
    request: ({ page }) => ({ query: { page: String(page) } }),
  });
  const rig = await rigOf(t, {
    uses: { large, small },
    reply: (req) => page((req as { maxBody: number }).maxBody),
    fn: async (f) => {
      const pod = rig.operator!.pod(1).held.get(f.id)!;
      const again = async (name: string, input: string): Promise<unknown> => {
        f.cut();
        await waitFor(() => pod.conn !== undefined);
        const frame = encodeFrame({ frame: "request", request: 1, ask: { call: "effect", name } }, Buffer.from(input));
        const { body } = await new Promise<{ body: Uint8Array }>((answer) => {
          pod.waiting.set(1, { frame, answer });
          f.raw(frame);
        });
        return JSON.parse(Buffer.from(body).toString()).body;
      };
      return [
        (await call(f, "large")).body,
        await again("large", ""),
        await again("small", '{"page":1}'),
        await again("small", '{"page":2}'),
      ];
    },
  });
  const booted = rig.boot();
  const { result } = await doneOf(booted, await booted.start());
  assert.deepEqual(result.value, [String(16 << 20), String(16 << 20), "1024", "1024"]);
  assert.deepEqual(
    rig.fake.starts.map(({ req }) => [(req as { maxBody: number }).maxBody, (req as { query?: object }).query]),
    [
      [16 << 20, undefined],
      [16 << 20, undefined],
      [1024, { page: "1" }],
      [1024, { page: "2" }],
    ],
  );
});

test("the timeout of a Query ends the wait for its call: the output is `timeout`, and no other run starts", async (t) => {
  const got = await outcomeOf(t, { timeout: "0.3s", fn: (f) => call(f, "runs", { page: 1 }) });
  assert.deepEqual(got.result, { outcome: "timeout" });
  assert.deepEqual([got.fake.starts.length, got.written().length], [1, 1]);
  const polls = got.fake.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 4 * got.fake.hold));
  assert.equal(got.fake.calls.length, polls);
});

test("the exit of the state ends the wait for each call: nothing polls the Effector any more, and the pod goes", async (t) => {
  const rig = await rigOf(t, { fn: (f) => Promise.all([1, 2].map((n) => call(f, "runs", { page: n }))) });
  const { host, start } = rig.boot();
  const runId = await start();
  await waitFor(() => rig.fake.starts.length === 2);
  host.sendToGate(runId, "leave", { type: "leave" } as never);
  await waitFor(() => host.status(runId)?.value === "left");
  await waitFor(() => rig.kube.object("functions", rig.written()[0]!) === undefined);
  const polls = rig.fake.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 4 * rig.fake.hold));
  assert.equal(rig.fake.calls.length, polls);
  assert.deepEqual(rig.fake.stopped, [], "a read has no stop route");
  assert.deepEqual(
    Object.values(await rowsOf(rig, runId)).map((r) => r.state),
    ["aborted"],
  );
});
