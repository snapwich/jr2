// The Effector's wire from the Orchestrator's side (ADR-0068): the golden fixtures the Go tests
// read too (`packages/custodian/testdata/wire/`), and the real client against an in-process fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { z } from "zod";
import { headAndBytes } from "@jr2/agent-protocol/head-and-bytes";
import {
  createEffectorClient,
  createMacClient,
  DispatchOutputShape,
  DispatchStartShape,
  EffectorForged,
  EffectorMalformed,
  EffectorNotSent,
  EffectorRefused,
  EffectStateShape,
  MacAnswerShape,
  MacRequestShape,
  MAX_HTTP_BODY_BYTES,
  PushOutputShape,
  CommandPodOutputShape,
  CommandPodStartShape,
  RefusalShape,
  ScriptCallShape,
  ScriptCallStateShape,
  ScriptOpenShape,
  ScriptStateShape,
  StartRequestShape,
  streamPartOf,
  StreamShape,
  type CommandPodStart,
  type EffectorTransport,
  type HttpStartRequest,
} from "../../src/effects/effector-wire.ts";
import { basic, bearer, file, httpParts, secret, startRequestOf, text } from "../../src/effects/http-parts.ts";
import type { McpParts } from "../../src/effects/effect.ts";
import { pushParts, pushStartOf, fileStartOf } from "../../src/effects/sandbox-effect.ts";
import {
  argvOf,
  commandFilesOf,
  commandParts,
  commandStartOf,
  type CommandOptions,
} from "../../src/effects/command-parts.ts";
import { arg, fileAt } from "../../src/effects/effect.ts";
import { dispatchParts, dispatchStartOf } from "../../src/effects/dispatch-effect.ts";
import { mcp, mcpStartOf } from "../../src/effects/mcp-effect.ts";
import { FakeEffector, noBytes } from "../_effector.ts";

/** The fixtures, by the relative path the ADR names: one directory both languages read. */
const FIXTURES = fileURLToPath(new URL("../../../custodian/testdata/wire/", import.meta.url));
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const named = (prefix: string): string[] => readdirSync(FIXTURES).filter((f) => f.startsWith(prefix));

test("a pin is a full commit id, sha-1 or sha-256: another length is refused before anything is sent", () => {
  const pin = (sha: string) =>
    pushStartOf(pushParts({ pin: true }), repo("https://github.com/ourorg/app.git"), "jr2/run-1", { sha });
  assert.equal(pin("1".repeat(40)).push.pin, "1".repeat(40));
  assert.equal(pin("1".repeat(64)).push.pin, "1".repeat(64));
  for (const sha of ["1".repeat(39), "1".repeat(50), "1".repeat(65), "A".repeat(40)]) {
    assert.throws(() => pin(sha), /its input's sha is not a full commit id/, sha);
  }
});

test("every request fixture is what a definition encodes", () => {
  const cases: Record<string, unknown> = {
    "request.get-minimal.json": startRequestOf(
      httpParts({ method: "GET", url: "https://api.example.com/v1/status" }),
      {},
    ),
    "request.post-json-bearer.json": startRequestOf(
      httpParts({
        method: "POST",
        url: "https://jira.example.com/rest/api/2/issue",
        headers: { accept: "application/json" },
        auth: bearer(secret("jira")),
        input: z.object({ key: z.string(), body: z.string() }),
      }),
      { path: ["PROJ-7", "comment"], json: { body: "Tests pass.", visibility: null, labels: ["ci", 1, true] } },
    ),
    "request.basic-secret-in-url.json": startRequestOf(
      httpParts({
        method: "PUT",
        url: text`https://api.telegram.org/bot${secret("telegram")}/sendMessage`,
        auth: basic("bot", secret("telegram-password")),
        timeout: "5s",
        maxBody: 1024,
      }),
      { text: "hello, world\n" },
    ),
    "request.auth-text-and-secret-header.json": startRequestOf(
      httpParts({
        method: "DELETE",
        url: "http://echo.jr2-seed.svc:8080/items",
        headers: { "x-api-key": text`${secret("api-key")}`, "x-trace": text`run ${"42"}` },
        auth: text`Token ${secret("api-key")} v2`,
        timeout: "10m",
        maxBody: 1,
      }),
      { path: ["a/b", "ü ñ", "%2e%2e", ".."] },
    ),
    // The Workspace's Effector's kinds (ADR-0067).
    "request.push-signed.json": pushStartOf(
      pushParts({ sign: true }),
      repo("git@github.com:ourorg/app.git"),
      "jr2/run-1",
      {},
      [{ published: "2".repeat(40), source: "1".repeat(40) }],
    ),
    // Every pair of the Repo Slot, oldest first; an unsigned squash's `squashed` rides beside its pair.
    "request.push-pairs.json": pushStartOf(
      pushParts({ sign: true }),
      repo("git@github.com:ourorg/app.git"),
      "jr2/run-1",
      {},
      [
        { published: "2".repeat(40), source: "1".repeat(40), squashed: "unsigned" },
        { published: "4".repeat(40), source: "3".repeat(40) },
      ],
    ),
    "request.push-pinned-squash.json": pushStartOf(
      pushParts({ pin: true, sign: true, squash: true, force: true }),
      repo("https://github.com/ourorg/app.git"),
      "jr2/run-1",
      { sha: "1".repeat(40), message: "Add the report" },
    ),
    // A SHA-256 Repo pins, and pairs, with its own 64-hex ids (ADR-0080).
    "request.push-pinned-sha256.json": pushStartOf(
      pushParts({ pin: true }),
      repo("https://github.com/ourorg/app.git"),
      "jr2/run-1",
      { sha: "1".repeat(64) },
      [{ published: "2".repeat(64), source: "3".repeat(64) }],
    ),
    // The Binding's base rides the push: the Effector reads the LFS server at it (ADR-0051, ADR-0067).
    "request.push-base.json": pushStartOf(
      pushParts({}),
      { ...repo("https://github.com/ourorg/app.git"), base: "release/2.x" },
      "jr2/run-1",
      {},
    ),
    "request.http-file-body.json": fileBodyExpecting(null),
    // An expected sha256 (ADR-0067): each string is one to compare, also one that is no sha256, which the Effector
    // settles `refused`. Only null, in the fixture above, is "no check".
    "request.http-file-body-sha256.json": fileBodyExpecting(
      "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    ),
    "request.http-file-body-sha256-of-an-agent.json": fileBodyExpecting("none"),
    // Query parameters, as they are: the Effector encodes them. And the largest bound of a body.
    "request.http-query-largest-body.json": startRequestOf(
      httpParts({ method: "GET", url: "https://api.example.com/search?v=1", maxBody: MAX_HTTP_BODY_BYTES }),
      { path: ["issues"], query: { q: 'is:open label:"needs review"', page: "2", "": "&=", ü: "%2e" } },
    ),
    // The dispatch kind (ADR-0071): a foreign start, its body whole, the token by name, the key.
    "request.dispatch-start.json": dispatchStartOf(
      dispatchParts("review", { target: { url: "https://ops.example.com/", token: secret("ops-instance") } }),
      { ticket: "PROJ-7", note: null, labels: ["ci", 1, true] },
      {
        run: "0b7e3c1a-5d2f-4e8b-9c6a-1f2e3d4c5b6a",
        slot: "review",
        effect: "3f1c7a52-1b2d-4c8e-9a0f-6b5d4e3c2a19",
        depth: 1,
        instance: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      },
    ),
    // The run's title (ADR-0009), percent-encoded, as its header carries it.
    "request.dispatch-title.json": dispatchStartOf(
      dispatchParts("review", { target: { url: "https://ops.example.com/", token: secret("ops-instance") } }),
      { ticket: "PROJ-7", note: null, labels: ["ci", 1, true] },
      {
        run: "0b7e3c1a-5d2f-4e8b-9c6a-1f2e3d4c5b6a",
        slot: "review",
        effect: "3f1c7a52-1b2d-4c8e-9a0f-6b5d4e3c2a19",
        depth: 1,
        instance: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      },
      undefined,
      "Größe 100%",
    ),
    // A key-only ask (ADR-0071): the slot's schema refused the body, so the start carries none.
    "request.dispatch-key-only.json": dispatchStartOf(
      dispatchParts("review", { target: { url: "https://ops.example.com/", token: secret("ops-instance") } }),
      undefined,
      {
        run: "0b7e3c1a-5d2f-4e8b-9c6a-1f2e3d4c5b6a",
        slot: "review",
        effect: "3f1c7a52-1b2d-4c8e-9a0f-6b5d4e3c2a19",
        depth: 1,
        instance: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      },
    ),
    "request.dispatch-wait.json": dispatchStartOf(
      dispatchParts("task/review-loop", {
        wait: true,
        target: { url: "http://jr2-orchestrator.jr2-e2e.svc:4000", token: secret("self-token") },
      }),
      { repo: "https://github.com/ourorg/app.git", branch: "jr2/run-1" },
      {
        run: "0b7e3c1a-5d2f-4e8b-9c6a-1f2e3d4c5b6a",
        slot: "loop",
        effect: "7d2e9b40-3c1f-4a6d-8e5b-2a9c0f1e3d47",
        depth: 2,
        instance: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      },
    ),
    // The mcp kind (ADR-0079): the server by its name, one request; the url and the secret are the
    // Effector's, from effector.json. No timeout: the server's applies.
    "request.mcp-call.json": mcpStartOf(mcpParts(mcp.call("slack-acme", "post_message")), {
      channel: "#releases",
      text: "v1 is out",
      draft: null,
    }),
    "request.mcp-read-timeout.json": mcpStartOf(
      mcpParts(mcp.read("notes", "file:///release/notes.md", { timeout: "90s", maxBody: 1024 })),
      {},
    ),
    "request.mcp-prompt.json": mcpStartOf(mcpParts(mcp.prompt("notes", "release-note")), { version: "1.2.0" }),
  };
  const requests = named("request.");
  assert.deepEqual(requests.sort(), Object.keys(cases).sort(), "one case per request fixture");
  for (const [name, encoded] of Object.entries(cases)) {
    assert.deepEqual(JSON.parse(JSON.stringify(encoded)), normalize(fixture(name)), name);
  }
});

/** A file body's start, with the sha256 that its author expects. */
function fileBodyExpecting(sha256: string | null): HttpStartRequest {
  return fileStartOf(
    httpParts({
      method: "PUT",
      url: "https://files.example.com/reports",
      auth: bearer(secret("files")),
      body: file("dist/report.pdf", { contentType: "application/pdf" }),
    }),
    "app/jr2-run-1",
    { path: "dist/report.pdf", ...(sha256 === null ? {} : { sha256 }) },
  );
}

test("the start fixtures of a command are what a definition encodes (ADR-0068)", () => {
  const url = "https://github.com/ourorg/app.git";
  const tree = "app/jr2-run-1";
  const clone = { repo: { gitDir: "app/default/.git", worktree: tree }, url, branch: "jr2/run-1" };
  const pin = "3f1c2b7a9d4e4f60a1b2c3d4e5f6071829304a5b";
  const sha256 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const from = { to: "package.tgz", from: arg("tarball"), sha256: arg("sha256") };
  const encode = (
    argv: Parameters<typeof commandParts>[0],
    options: CommandOptions,
    run: { worktree?: string; clone?: typeof clone & { pin?: string } } = {},
  ) => {
    const parts = commandParts(argv, options);
    const input = { tarball: "dist/app-1.2.0.tgz", sha256 };
    const files = commandFilesOf("slot", parts, input, run.worktree ?? tree);
    assert.ok(!("fault" in files), JSON.stringify(files));
    return commandStartOf(parts, {
      argv: argvOf("slot", parts, input),
      ...files,
      ...(run.clone ? { clone: run.clone } : {}),
      value: "q8Zt0bW3nY5kR1xV7mC2pL9sD4fH6jK0",
    });
  };
  const cases: Record<string, unknown> = {
    "command.start-files-and-secrets.json": encode(["npm", "publish", fileAt("package.tgz")], {
      env: { CI: "1", DOCKER_FILE: fileAt(".docker/config.json") },
      secrets: { NPM_TOKEN: secret("npm-token"), NPM_TOKEN_FILE: secret("npm-token").path },
      files: [from, { to: ".docker/config.json", text: text`{"auths":{"ghcr.io":{"auth":"${secret("ghcr-auth")}"}}}` }],
      tail: 0,
    }),
    "command.start-no-worktree.json": encode(["psql", "-f", "-"], {
      secrets: { PGPASSWORD: secret("pg") },
      stdin: "select 1;\n",
      worktree: false,
      timeout: "10m",
    }),
    "command.start-pin-and-files.json": encode(
      ["npm", "test"],
      { pin: true, files: [from], timeout: "10m" },
      { clone: { ...clone, pin } },
    ),
    "command.start-pin.json": encode(
      ["npm", "test"],
      { pin: true, output: z.object({}), timeout: "10m" },
      { clone: { ...clone, pin } },
    ),
    "command.start-secret-on-the-tip.json": encode(
      ["make", "release"],
      { secrets: { NPM_TOKEN: secret("npm-token") }, tail: 0, timeout: "10m" },
      { clone },
    ),
  };
  for (const [name, encoded] of Object.entries(cases)) {
    assert.deepEqual(CommandPodStartShape.parse(encoded), fixture(name), name);
  }
  // In a Workspace with no Repo Slot the file is beneath the work root, and no check has a word of its own.
  const root = encode(
    ["wc", fileAt("a.txt")],
    { files: [{ to: "a.txt", from: "a.txt" }], timeout: "10m" },
    { worktree: "." },
  );
  const { maxOutput: _maxOutput, ...rest } = (fixture("command.start-file-of-the-work-root.json") as CommandPodStart)
    .command;
  assert.deepEqual(root.command, rest);
});

/** An mcp Effect's parts, off its slot logic. */
function mcpParts(logic: unknown): McpParts {
  return (logic as { effect: McpParts }).effect;
}

/** A Repo Slot's repositories as the request fixtures name them. */
function repo(url: string) {
  return { gitDir: "app/default/.git", worktree: "app/jr2-run-1", url };
}

/** The fixture `x-trace` header is two literal parts; the `text` template joins adjacent text. */
function normalize(v: unknown): unknown {
  const req = v as { headers?: Record<string, Array<{ text?: string; secret?: string }>> };
  for (const parts of Object.values(req.headers ?? {})) {
    for (let i = parts.length - 1; i > 0; i--) {
      if (parts[i]!.text !== undefined && parts[i - 1]!.text !== undefined) {
        parts[i - 1]!.text += parts[i]!.text!;
        parts.splice(i, 1);
      }
    }
  }
  return v;
}

test("the request's zod shape, which its type is inferred from, takes every request fixture and refuses each reject", () => {
  const requests = named("request.");
  assert.ok(requests.length > 0);
  for (const name of requests) {
    const parsed = StartRequestShape.safeParse(fixture(name));
    assert.ok(parsed.success, name);
    assert.deepEqual(parsed.data, fixture(name), name);
  }
  const rejects = named("reject.request");
  assert.ok(rejects.length > 0);
  for (const name of rejects) assert.ok(!StartRequestShape.safeParse(fixture(name)).success, name);
  // What a definition encodes is the shape's too.
  const encoded = startRequestOf(
    httpParts({ method: "POST", url: text`https://api.example.com/a`, auth: basic("bot", secret("pw")) }),
    { json: { n: 1 } },
  );
  assert.ok(StartRequestShape.safeParse(JSON.parse(JSON.stringify(encoded))).success);
});

test("a header the Effector refuses is one the definition refuses when the Machine loads: one reject fixture per name", () => {
  const rejects = named("reject.request-header-");
  assert.ok(rejects.length >= 9);
  for (const name of rejects) {
    const headers = (fixture(name) as { headers: Record<string, unknown> }).headers;
    for (const header of Object.keys(headers)) {
      assert.throws(
        () => httpParts({ method: "GET", url: "https://api.example.com/v1", headers: { [header]: "x" } }),
        /is not a header an Effect sets/,
        `${name}: ${header}`,
      );
    }
  }
});

test("every answer fixture decodes strictly; every reject fixture is refused", () => {
  for (const name of named("response.")) {
    const shape = name.includes("refusal") ? RefusalShape : EffectStateShape;
    assert.ok(shape.safeParse(fixture(name)).success, name);
  }
  for (const name of named("reject.response")) {
    assert.ok(!EffectStateShape.safeParse(fixture(name)).success, name);
  }
});

test("the fixtures of a pinned Script's routes: each request and each answer parses, and each reject is refused (ADR-0068)", () => {
  const shapes = {
    open: ScriptOpenShape,
    state: ScriptStateShape,
    call: ScriptCallShape,
    answer: ScriptCallStateShape,
  };
  for (const [name, shape] of Object.entries(shapes)) {
    const good = named(`script.${name}`);
    assert.ok(good.length > 0, name);
    for (const file of good) assert.deepEqual(shape.parse(fixture(file)), fixture(file), file);
  }
  const rejects = named("script.reject-");
  assert.ok(rejects.length >= 14);
  for (const file of rejects) {
    const shape = file.startsWith("script.reject-open-") ? ScriptOpenShape : ScriptCallShape;
    assert.ok(!shape.safeParse(fixture(file)).success, file);
  }
});

test("the fixtures of the start and the output of a command in a Command pod: each good one parses, and each reject is refused (ADR-0068)", () => {
  for (const [name, shape] of Object.entries({ start: CommandPodStartShape, output: CommandPodOutputShape })) {
    const good = named(`command.${name}-`);
    const rejects = named(`command.reject-${name}-`);
    assert.ok(good.length >= 6 && rejects.length >= 5, name);
    for (const file of good) assert.deepEqual(shape.parse(fixture(file)), fixture(file), file);
    for (const file of rejects) assert.ok(!shape.safeParse(fixture(file)).success, file);
  }
});

test("the fixtures of a stream: each answer parses, each reject is refused, and a part goes on at the position of its ask (ADR-0068)", () => {
  const good = named("stream.answer-");
  const rejects = named("stream.reject-");
  assert.ok(good.length >= 4 && rejects.length >= 4);
  for (const file of good) assert.deepEqual(StreamShape.parse(fixture(file)), fixture(file), file);
  for (const file of rejects) assert.ok(!StreamShape.safeParse(fixture(file)).success, file);
  const body = headAndBytes(fixture("stream.answer-start.json"), [Buffer.from("né\nb\u20ac")]);
  assert.deepEqual(streamPartOf(body, 0), { text: "né\nb\u20ac", next: 8, dropped: 0, ended: false });
  assert.equal(streamPartOf(body, undefined).next, 8);
  for (const offset of [1, 8]) assert.throws(() => streamPartOf(body, offset), EffectorMalformed);
  const late = headAndBytes(fixture("stream.answer-dropped.json"), [new Uint8Array(1572864 - 524288 - 4)]);
  assert.equal(streamPartOf(late, 4).dropped, 524288);
});

test("the client asks for the stream of a command on the replica that holds it (ADR-0068)", async () => {
  const sent: string[] = [];
  const answers = [
    { status: 200, bytes: headAndBytes(fixture("stream.answer-start.json"), [Buffer.from("one\ntwo\n")]) },
    { status: 404, bytes: Buffer.from("{}") },
    { status: 400, bytes: Buffer.from("{}") },
    { status: 502, bytes: Buffer.from("") },
  ];
  const client = createEffectorClient({
    transport: {
      proven: true,
      replicas: async () => assert.fail("the replica is known"),
      send: async () => assert.fail("the answer is bytes"),
      sendBytes: async (address, method, path) => (sent.push(`${method} ${address}${path}`), answers.shift()!),
    },
  });
  const replica = { name: "a", address: "10.0.0.1:8444" };
  assert.equal((await client.stream(replica, "e/1", undefined, signal))?.text, "one\ntwo\n");
  assert.equal(await client.stream(replica, "e/1", 8, signal), undefined);
  assert.deepEqual(sent, ["GET 10.0.0.1:8444/effects/e%2F1/stream", "GET 10.0.0.1:8444/effects/e%2F1/stream?offset=8"]);
  await assert.rejects(client.stream(replica, "e/1", 8, signal), EffectorRefused);
  await assert.rejects(client.stream(replica, "e/1", 8, signal), /with 502/);
});

test("the mac check's fixtures: the request and the answers parse, each reject is refused, and the signature is the HMAC of the bytes (ADR-0068)", () => {
  const req = MacRequestShape.parse(fixture("mac.request.json"));
  const want = createHmac(req.alg, "the-github-hook-secret").update(Buffer.from(req.bytes, "base64")).digest("base64");
  assert.equal(req.signature, want);
  for (const name of named("mac.answer-")) assert.ok(MacAnswerShape.safeParse(fixture(name)).success, name);
  const rejects = named("mac.reject-");
  assert.ok(rejects.length >= 4);
  for (const name of rejects) {
    const shape = name.startsWith("mac.reject-answer-") ? MacAnswerShape : MacRequestShape;
    assert.ok(!shape.safeParse(fixture(name)).success, name);
  }
});

test("a dispatch's answers decode as a dispatch's outcome set, and its `refused` is told from an http one by its fields", () => {
  const outcomes: Record<string, string> = {
    "response.settled-dispatch-started.json": "started",
    "response.settled-dispatch-settled.json": "settled",
    "response.settled-dispatch-refused.json": "refused",
    "response.settled-dispatch-unreachable.json": "unreachable",
    "response.settled-dispatch-absent.json": "absent",
  };
  assert.deepEqual(named("response.settled-dispatch-").sort(), Object.keys(outcomes).sort());
  for (const [name, outcome] of Object.entries(outcomes)) {
    const state = EffectStateShape.parse(fixture(name));
    assert.deepEqual(state, fixture(name), name);
    const output = DispatchOutputShape.parse(state.output);
    assert.equal(output.outcome, outcome, name);
  }
  // The callee's output passes through whole, whatever its JSON.
  const settled = DispatchOutputShape.parse(
    (fixture("response.settled-dispatch-settled.json") as { output: unknown }).output,
  );
  assert.deepEqual((settled as { output: unknown }).output, {
    verdict: "approve",
    notes: ["[secret:ops-instance]"],
    score: 0.9,
    extra: null,
  });
  // An http `refused` has a reason; a dispatch's has the door's status and report.
  const http = (fixture("response.settled-refused.json") as { output: unknown }).output;
  assert.ok(!DispatchOutputShape.safeParse(http).success);
  assert.ok(!DispatchOutputShape.safeParse({ outcome: "refused", status: 400, reason: "x" }).success);
  // A settled status is one the Machine's type names: another word is malformed, never output.
  for (const status of ["done", "failed", "error", "cancelled", "lost", "drifted", "live"]) {
    assert.ok(DispatchOutputShape.safeParse({ outcome: "settled", run: "r", status }).success, status);
  }
  for (const status of ["active", "stopped", ""]) {
    assert.ok(!DispatchOutputShape.safeParse({ outcome: "settled", run: "r", status }).success, status);
  }
});

test("a dispatch start's shape refuses a url that is not an origin, a name `jr2 run` would not take, and no caller instance", () => {
  const good = fixture("request.dispatch-start.json") as Record<string, unknown>;
  assert.ok(DispatchStartShape.safeParse(good).success);
  for (const url of ["https://ops.example.com/x", "https://u:p@ops.example.com", "https://ops.example.com?a=1"]) {
    assert.ok(!StartRequestShape.safeParse({ ...good, url: [{ text: url }] }).success, url);
  }
  assert.ok(!StartRequestShape.safeParse({ ...good, url: [{ text: "https://a" }, { secret: "s" }] }).success);
  for (const workflow of ["", "Review", "a/b/c", "../x"]) {
    assert.ok(!StartRequestShape.safeParse({ ...good, workflow }).success, workflow);
  }
  const { instance: _instance, ...by } = good.dispatchedBy as Record<string, unknown>;
  assert.ok(!StartRequestShape.safeParse({ ...good, dispatchedBy: by }).success);
});

const req = startRequestOf(httpParts({ method: "GET", url: "https://api.example.com" }), {});
const signal = new AbortController().signal;

test("the client starts on a replica, which its answer names, and polls that replica", async () => {
  const fake = new FakeEffector(["a", "b"]);
  const client = createEffectorClient({ transport: fake.transport });
  const started = await client.start("e1", req, signal);
  assert.equal(started.state, "running");
  const holder = fake.starts[0]!.replica;
  assert.equal(started.replica.name, holder);
  fake.settle({ outcome: "unknown", reason: "r" });
  const polled = await client.poll(started.replica, "e1", signal);
  assert.equal(polled.state, "settled");
  assert.ok(fake.calls.filter((c) => c.method === "GET").every((c) => c.address === started.replica.address));
});

test("a client takes only a transport that proves both keys, and a start sends no signature and no bearer (ADR-0058, ADR-0068)", async () => {
  const fake = new FakeEffector(["a"]);
  const unproven = { replicas: fake.transport.replicas, send: fake.transport.send } as unknown as EffectorTransport;
  assert.throws(() => createEffectorClient({ transport: unproven }), /proves both keys/);
  assert.throws(() => createMacClient({ transport: unproven }), /proves both keys/);
  const sent: Array<Parameters<EffectorTransport["send"]>> = [];
  const recording: EffectorTransport = {
    proven: true,
    replicas: fake.transport.replicas,
    sendBytes: noBytes,
    send: (...args) => {
      sent.push(args);
      return fake.transport.send(...args);
    },
  };
  await createEffectorClient({ transport: recording }).start("e1", req, signal);
  assert.deepEqual(
    sent.map((s) => s[3]),
    [{ "content-type": "application/json" }],
  );
});

test("find asks every replica: the one that holds it, or none", async () => {
  const fake = new FakeEffector(["a", "b", "c"]);
  const client = createEffectorClient({ transport: fake.transport });
  await client.start("e1", req, signal);
  const found = await client.find("e1", signal);
  assert.equal(found?.replica.name, fake.starts[0]!.replica);
  assert.equal(await client.find("nobody", signal), undefined);
  assert.equal(fake.calls.filter((c) => c.method === "GET" && c.path === "/effects/nobody").length, 3);
});

test("a drop goes to the path of the outcome: gone, held by no replica, in flight, and an answer that is none of these (ADR-0068, ADR-0090)", async () => {
  const sent: string[] = [];
  const answering = (status: number, name: string) =>
    createEffectorClient({
      transport: {
        proven: true,
        replicas: async () => ["10.0.0.1:8444"],
        sendBytes: noBytes,
        send: async (_address, method, path) => {
          sent.push(`${method} ${path}`);
          return { status, headers: {}, body: JSON.stringify(fixture(name)) };
        },
      },
    }).drop("e1", signal);
  assert.equal(await answering(200, "response.dropped.json"), true);
  assert.equal(await answering(404, "response.unknown.json"), true);
  assert.equal(await answering(405, "response.refusal-drop.json"), false);
  await assert.rejects(answering(200, "response.settled-unknown.json"), /answered a drop with 200/);
  await assert.rejects(answering(400, "response.refusal-malformed.json"), /answered a drop with 400/);
  assert.deepEqual(new Set(sent), new Set(["DELETE /effects/e1/outcome"]));
});

test("a stopping replica starts nothing, and another takes it; none left is EffectorNotSent", async () => {
  const fake = new FakeEffector(["a", "b"]);
  fake.replica("a").stopping = true;
  const client = createEffectorClient({ transport: fake.transport });
  const started = await client.start("e1", req, signal);
  assert.equal(started.replica.name, "b");
  fake.replica("b").stopping = true;
  await assert.rejects(client.start("e2", req, signal), EffectorNotSent);
  fake.replica("a").down = true;
  fake.replica("b").down = true;
  await assert.rejects(client.start("e3", req, signal), EffectorNotSent);
});

test("a peer that does not prove the Effector's key is forged, and starts nothing; a 400 is a refusal", async () => {
  const impostor = new FakeEffector(["a"], { impostor: true });
  await assert.rejects(
    createEffectorClient({ transport: impostor.transport }).start("e1", req, signal),
    EffectorForged,
  );
  assert.equal(impostor.starts.length, 0);
  const refusing: EffectorTransport = {
    proven: true,
    replicas: async () => ["10.0.0.1:8444"],
    sendBytes: noBytes,
    send: async () => ({ status: 400, headers: {}, body: '{"error":"the request is malformed: x"}' }),
  };
  await assert.rejects(createEffectorClient({ transport: refusing }).start("e1", req, signal), EffectorRefused);
});

test("a `pushed` with no `newCommits` parses: a live Sandbox's older Effector sends none after `jr2 up` (ADR-0037, ADR-0067)", () => {
  const old = { outcome: "pushed", published: "2".repeat(40), source: "1".repeat(40) };
  assert.deepEqual(PushOutputShape.parse(old), old);
  assert.equal(PushOutputShape.safeParse({ ...old, newCommits: -1 }).success, false);
});
