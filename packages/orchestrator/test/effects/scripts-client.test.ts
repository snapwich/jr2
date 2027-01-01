// The client of the routes of a pinned Script (ADR-0068): the examples of packages/custodian/testdata/wire/ go over the real
// client and the real mutual TLS, to a server in this process. test/function/script-in-command-pod.test.ts has the real
// Effector.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { HEAD_AND_BYTES, headAndBytes, readHeadAndBytes } from "@jr2/agent-protocol/head-and-bytes";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import {
  EffectorCallDefect,
  EffectorForged,
  EffectorMalformed,
  EffectorNotSent,
  EffectorRefused,
  createEffectorClient,
  pinnedEffectorTransport,
  type ScriptCall,
  type ScriptOpen,
} from "../../src/effects/effector-wire.ts";
import { createScriptsClient, EffectorBusy } from "../../src/effects/scripts-client.ts";
import { pinnedHarness, type PinnedRequest } from "../_pinned-harness.ts";

const FIXTURES = fileURLToPath(new URL("../../../custodian/testdata/wire/", import.meta.url));
const fixture = (name: string): unknown => JSON.parse(readFileSync(FIXTURES + name, "utf8"));
const named = (prefix: string): string[] => readdirSync(FIXTURES).filter((f) => f.startsWith(prefix));
const signal = AbortSignal.timeout(20_000);
const none = new Uint8Array(0);

/** A client, and an Effector that gives `answers` in turn: a status, and a JSON value or bytes. */
function rig(answers: Array<{ status: number; body: unknown }>, own = makeKeyCert(), proves = own) {
  const mine = makeKeyCert();
  const seen: PinnedRequest[] = [];
  const peer = pinnedHarness(proves, mine.publicKey, (req: PinnedRequest, res: ServerResponse) => {
    seen.push(req);
    const { status, body } = answers.shift()!;
    res.writeHead(status);
    res.end(body instanceof Uint8Array ? body : JSON.stringify(body));
  });
  const transport = pinnedEffectorTransport({
    own: mine,
    address: () => "10.0.0.9",
    effectorKey: () => own.publicKey,
    connect: peer.connect,
  });
  return { seen, client: createScriptsClient(transport), transport };
}

test("each example of a state and of an answer comes back, and each example of a request goes out as it is", async () => {
  const req = fixture("script.open.json") as ScriptOpen;
  for (const name of named("script.state-")) {
    const { client, seen } = rig([{ status: name.includes("unknown") ? 404 : 202, body: fixture(name) }]);
    assert.deepEqual(await client.open("7f0c", req, signal), fixture(name), name);
    assert.deepEqual([seen[0]!.method, seen[0]!.url], ["POST", "/scripts/7f0c"]);
    assert.deepEqual(JSON.parse(String(seen[0]!.body)), req);
  }
  const answers = named("script.answer-");
  const calls = named("script.call-");
  assert.ok(answers.length >= 10 && calls.length >= 5);
  for (const name of answers) {
    const bytes = Buffer.from("é\u0000b");
    const { client } = rig([{ status: 200, body: headAndBytes(fixture(name), [bytes]) }]);
    const got = await client.readCall("7f0c.2", 3, signal);
    assert.deepEqual([got.state, Buffer.from(got.bytes)], [fixture(name), bytes], name);
  }
  for (const name of calls) {
    const running = headAndBytes(fixture("script.answer-running.json"), []);
    const { client, seen } = rig([{ status: 202, body: running }]);
    await client.startCall("7f0c.2", 3, fixture(name) as ScriptCall, Buffer.from("in"), signal);
    const [{ method, url, type, body }] = seen as [PinnedRequest];
    assert.deepEqual([method, url, type], ["POST", "/scripts/7f0c.2/calls/3", HEAD_AND_BYTES]);
    const sent = readHeadAndBytes(new Uint8Array(body), 1 << 20);
    assert.ok(!("fault" in sent));
    assert.deepEqual([sent.head, Buffer.from(sent.bytes).toString()], [fixture(name), "in"], name);
  }
});

test("the client asks for the stream of a program at a position, and at none (ADR-0068)", async () => {
  const start = headAndBytes(fixture("stream.answer-start.json"), [Buffer.from("one\ntwo\n")]);
  const { client, seen } = rig([
    { status: 200, body: start },
    { status: 404, body: { error: "this Effector holds no program there" } },
    { status: 200, body: start },
  ]);
  const part = { text: "one\ntwo\n", next: 8, dropped: 0, ended: false };
  assert.deepEqual(await client.stream("7f0c.2", 3, undefined, signal), part);
  assert.equal(await client.stream("7f0c.2", 3, 8, signal), undefined);
  await assert.rejects(client.stream("7f0c.2", 3, 8, signal), EffectorMalformed);
  assert.deepEqual(
    seen.map((r) => `${r.method} ${r.url}`),
    ["", "?offset=8", "?offset=8"].map((query) => `GET /scripts/7f0c.2/calls/3/stream${query}`),
  );
});

test("each status that is no answer is a fault of its own", async () => {
  const call: ScriptCall = { call: "exists", path: "a" };
  const faults: Array<[number, unknown, new (...a: never[]) => Error]> = [
    [429, { error: "8 programs run" }, EffectorBusy],
    [400, { error: "the request is malformed" }, EffectorRefused],
    [503, { error: "stopping" }, EffectorNotSent],
    [200, { not: "the wire" }, EffectorMalformed],
  ];
  for (const [status, body, fault] of faults) {
    const { client } = rig([{ status, body }]);
    await assert.rejects(client.startCall("s", 1, call, none, signal), fault, String(status));
  }
  const { client } = rig([], makeKeyCert(), makeKeyCert());
  await assert.rejects(client.end("s", signal), EffectorForged);
});

test("a request that the client cannot make is a defect, which is a refusal and not a start that can have arrived (ADR-0067)", async () => {
  const { transport } = rig([]);
  const blob = new Blob(["x"]) as never;
  const wrong = {
    ...transport,
    send: (...[a, m, p, h, _body, s]: Parameters<typeof transport.send>) => transport.send(a, m, p, h, blob, s),
    sendBytes: (...[a, m, p, h, _body, s]: Parameters<typeof transport.sendBytes>) =>
      transport.sendBytes(a, m, p, h, blob, s),
  };
  await assert.rejects(
    createScriptsClient(wrong).startCall("s", 1, { call: "exists", path: "a" }, none, signal),
    EffectorCallDefect,
  );
  await assert.rejects(createEffectorClient({ transport: wrong }).start("e", {} as never, signal), EffectorCallDefect);
});
